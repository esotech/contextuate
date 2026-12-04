import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

HOOK_PATH = (
    Path(__file__).resolve().parent.parent
    / "harnesses"
    / "antigravity"
    / "hooks"
    / "session-guard.py"
)
SPEC = importlib.util.spec_from_file_location("session_guard", HOOK_PATH)
session_guard = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(session_guard)


def write_transcript(
    path: Path,
    *,
    step_idx: int,
    created_epoch: float,
    inp: int,
    cr: int,
    subagent: bool = False,
) -> None:
    iso = datetime.fromtimestamp(created_epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if subagent:
        step0 = {
            "step_index": 0,
            "source": "SYSTEM",
            "type": "SYSTEM_MESSAGE",
            "content": "sender=46c31333-0ed7-4bac-8b55-1b9237ad854b content=Do work",
        }
    else:
        step0 = {
            "step_index": 0,
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "content": "<USER_REQUEST>Hello</USER_REQUEST>",
        }
    planner = {
        "step_index": step_idx,
        "source": "MODEL",
        "type": "PLANNER_RESPONSE",
        "created_at": iso,
        "model": "gemini-4-medium",
        "input_tokens": inp,
        "cache_read_tokens": cr,
    }
    path.write_text(json.dumps(step0) + "\n" + json.dumps(planner) + "\n", encoding="utf-8")


class SessionGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.transcript = self.root / "transcript.jsonl"
        self.state = self.root / "state.json"
        self.now = 1_800_000_000.0
        for key in list(os.environ):
            if key.startswith("SESSION_GUARD_"):
                os.environ.pop(key, None)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def payload(self, *, inv: int = 1, user_input: str = "next step", conv: str = "conv-1") -> dict:
        return {
            "conversationId": conv,
            "transcriptPath": str(self.transcript),
            "invocationNum": inv,
            "lastUserInput": user_input,
            "modelName": "gemini-4-medium",
        }

    def test_warm_small_thread_passes_silently(self) -> None:
        write_transcript(self.transcript, step_idx=10, created_epoch=self.now - 120, inp=5000, cr=45000)
        res = session_guard.evaluate(self.payload(), now=self.now, state_path=self.state)
        self.assertEqual(res, {})

    def test_stale_cache_60m_150k_hard_stops_then_allows_resend(self) -> None:
        write_transcript(self.transcript, step_idx=42, created_epoch=self.now - 3900, inp=5000, cr=160000)
        res1 = session_guard.evaluate(self.payload(), now=self.now, state_path=self.state)
        self.assertEqual(res1.get("terminationBehavior"), "terminate")
        self.assertIn("Stale prompt-cache guard", res1["injectSteps"][0]["errorMessage"]["userMessage"])

        # Resend on same step overrides cleanly
        res2 = session_guard.evaluate(self.payload(), now=self.now + 5, state_path=self.state)
        self.assertEqual(res2, {})

    def test_stale_cache_120m_80k_hard_stops(self) -> None:
        write_transcript(self.transcript, step_idx=20, created_epoch=self.now - 7500, inp=2000, cr=85000)
        res = session_guard.evaluate(self.payload(), now=self.now, state_path=self.state)
        self.assertEqual(res.get("terminationBehavior"), "terminate")

    def test_inline_banner_fires_once_at_180k_with_zero_model_tokens(self) -> None:
        write_transcript(self.transcript, step_idx=50, created_epoch=self.now - 30, inp=4000, cr=182000)
        res1 = session_guard.evaluate(self.payload(), now=self.now, state_path=self.state)
        self.assertNotIn("terminationBehavior", res1)
        sm = res1["injectSteps"][0]["systemMessage"]
        self.assertEqual(sm["systemMessage"], "")
        self.assertIn("Context nudge", sm["metadata"]["user_markdown"])

        # Next turn at 195k does not repeat banner
        write_transcript(self.transcript, step_idx=52, created_epoch=self.now - 10, inp=4000, cr=191000)
        res2 = session_guard.evaluate(self.payload(), now=self.now + 20, state_path=self.state)
        self.assertEqual(res2, {})

    def test_context_ceiling_250k_hard_stops_then_cools_down_100k(self) -> None:
        write_transcript(self.transcript, step_idx=80, created_epoch=self.now - 20, inp=5000, cr=255000)
        res1 = session_guard.evaluate(self.payload(), now=self.now, state_path=self.state)
        self.assertEqual(res1.get("terminationBehavior"), "terminate")
        self.assertIn("Context ceiling guard", res1["injectSteps"][0]["errorMessage"]["userMessage"])

        # Resend overrides 250k band (anchored at 260k -> next checkpoint 360k)
        res2 = session_guard.evaluate(self.payload(), now=self.now + 5, state_path=self.state)
        self.assertEqual(res2, {})

        # 290k stays quiet (within +100k cooldown)
        write_transcript(self.transcript, step_idx=85, created_epoch=self.now + 10, inp=5000, cr=285000)
        res3 = session_guard.evaluate(self.payload(), now=self.now + 30, state_path=self.state)
        self.assertEqual(res3, {})

        # 365k triggers next ceiling band (260k + 100k = 360k)
        write_transcript(self.transcript, step_idx=95, created_epoch=self.now + 40, inp=5000, cr=360000)
        res4 = session_guard.evaluate(self.payload(), now=self.now + 60, state_path=self.state)
        self.assertEqual(res4.get("terminationBehavior"), "terminate")

    def test_force_prefix_records_cooldown_for_subsequent_normal_turns(self) -> None:
        write_transcript(self.transcript, step_idx=90, created_epoch=self.now - 9000, inp=5000, cr=340000)
        # First turn uses !force -> passes AND records stale ack + ceiling cooldown (345k + 100k = 445k)
        self.assertEqual(
            session_guard.evaluate(self.payload(user_input="!force continue"), now=self.now, state_path=self.state),
            {},
        )
        # Subsequent normal turn at 360k stays quiet (within +100k cooldown)
        write_transcript(self.transcript, step_idx=92, created_epoch=self.now + 10, inp=5000, cr=355000)
        self.assertEqual(session_guard.evaluate(self.payload(), now=self.now + 20, state_path=self.state), {})
        # Reaching 450k triggers next ceiling checkpoint
        write_transcript(self.transcript, step_idx=98, created_epoch=self.now + 30, inp=5000, cr=445000)
        res = session_guard.evaluate(self.payload(), now=self.now + 40, state_path=self.state)
        self.assertEqual(res.get("terminationBehavior"), "terminate")

    def test_compact_btw_and_force_always_bypass(self) -> None:
        write_transcript(self.transcript, step_idx=99, created_epoch=self.now - 9000, inp=10000, cr=300000)
        for msg in ("/compact", "/compact keep summary", "/btw quick check", "!force keep going", "--force run", "/continue"):
            res = session_guard.evaluate(self.payload(user_input=msg), now=self.now, state_path=self.state)
            self.assertEqual(res, {}, f"expected bypass for {msg!r}")

    def test_post_compact_resets_nudge_and_ceiling_bands(self) -> None:
        write_transcript(self.transcript, step_idx=80, created_epoch=self.now - 20, inp=5000, cr=255000)
        session_guard.evaluate(self.payload(), now=self.now, state_path=self.state)
        session_guard.evaluate(self.payload(), now=self.now + 5, state_path=self.state)  # ack 250k

        # Simulate /compact shrinking context to 30k
        write_transcript(self.transcript, step_idx=82, created_epoch=self.now + 10, inp=30000, cr=0)
        self.assertEqual(session_guard.evaluate(self.payload(), now=self.now + 15, state_path=self.state), {})

        # Later growing back to 260k triggers ceiling again
        write_transcript(self.transcript, step_idx=120, created_epoch=self.now + 100, inp=5000, cr=255000)
        res = session_guard.evaluate(self.payload(), now=self.now + 110, state_path=self.state)
        self.assertEqual(res.get("terminationBehavior"), "terminate")

    def test_skips_mid_loop_and_subagents_and_fails_open(self) -> None:
        write_transcript(self.transcript, step_idx=80, created_epoch=self.now - 9000, inp=10000, cr=300000)
        self.assertEqual(session_guard.evaluate(self.payload(inv=2), now=self.now, state_path=self.state), {})

        sub = self.root / "sub.jsonl"
        write_transcript(sub, step_idx=80, created_epoch=self.now - 9000, inp=10000, cr=300000, subagent=True)
        p = self.payload()
        p["transcriptPath"] = str(sub)
        self.assertEqual(session_guard.evaluate(p, now=self.now, state_path=self.state), {})

        p["transcriptPath"] = str(self.root / "missing.jsonl")
        self.assertEqual(session_guard.evaluate(p, now=self.now, state_path=self.state), {})

    def test_cli_stdin_malformed_json_fails_open(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(HOOK_PATH)],
            input="not-valid-json{{{",
            text=True,
            capture_output=True,
            check=True,
        )
        self.assertEqual(json.loads(proc.stdout.strip()), {})


if __name__ == "__main__":
    unittest.main()
