import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("shard", Path(__file__).with_name("test_host_core_shard.py"))
shard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shard)


class ShardTests(unittest.TestCase):
    def test_partition_is_balanced_exhaustive_disjoint_and_order_independent(self):
        names = [f"module::case_{i:04}" for i in range(1498)]
        parts = [shard.partition(names, i, 4) for i in range(4)]
        self.assertEqual(sorted(sum(parts, [])), sorted(names))
        self.assertEqual(len(set(sum(parts, []))), len(names))
        self.assertLessEqual(max(map(len, parts)) - min(map(len, parts)), 1)
        self.assertEqual(parts, [shard.partition(list(reversed(names)), i, 4) for i in range(4)])

    def test_invalid_or_empty_inputs_fail_closed(self):
        for names, index, count in [([], 0, 1), (["a", "a"], 0, 1), (["a"], 1, 2),
                                    (["a"], -1, 1), (["a"], 0, 0), (["a"], 0, 33)]:
            with self.assertRaises(ValueError):
                shard.partition(names, index, count)

    def test_inventory_preserves_ignored_names_and_checks_summary(self):
        self.assertEqual(shard.inventory("a::ordinary: test\na::ignored: test\n\n2 tests, 0 benchmarks\n"),
                         ["a::ordinary", "a::ignored"])
        for text in ["", "a: test\n2 tests, 0 benchmarks", "a: test\n1 test, 1 benchmark",
                     "a: test\na: test\n2 tests, 0 benchmarks"]:
            with self.assertRaises(ValueError):
                shard.inventory(text)

    def fixture(self, executable):
        return [json.dumps({"packages": [{"name": "host-core", "targets": [{"kind": ["bin"]}]}]}),
                json.dumps({"reason": "compiler-artifact", "profile": {"test": True}, "executable": executable}),
                "module::b: test\nmodule::a: test\n2 tests, 0 benchmarks\n", None]

    def test_invocation_uses_multiple_exact_filters_without_skips(self):
        with tempfile.NamedTemporaryFile() as binary:
            with patch.object(shard, "checked", side_effect=self.fixture(binary.name)) as run:
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(shard.main(["--index", "0", "--count", "1"]), 0)
                self.assertEqual(run.call_args.args[0], [str(Path(binary.name).resolve()), "--exact", "module::a", "module::b"])
                self.assertEqual(run.call_args_list[1].args[0], ["cargo", "test", "-p", "host-core", "--locked", "--no-run", "--message-format=json"])

    def test_dry_discovery_never_executes_selected_tests(self):
        with tempfile.NamedTemporaryFile() as binary:
            with patch.object(shard, "checked", side_effect=self.fixture(binary.name)) as run:
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(shard.main(["--index", "1", "--count", "2", "--list-only"]), 0)
                self.assertEqual(run.call_count, 3)

    def test_test_failure_propagates(self):
        with tempfile.NamedTemporaryFile() as binary:
            results = self.fixture(binary.name)
            results[-1] = subprocess.CalledProcessError(101, [binary.name])
            with patch.object(shard, "checked", side_effect=results):
                with contextlib.redirect_stdout(io.StringIO()):
                    with self.assertRaises(subprocess.CalledProcessError):
                        shard.main(["--index", "0", "--count", "1"])

    def test_new_target_cannot_silently_escape_coverage(self):
        data = {"packages": [{"name": "host-core", "targets": [{"kind": ["bin"]}, {"kind": ["lib"]}]}]}
        with patch.object(shard, "checked", return_value=json.dumps(data)) as run:
            with self.assertRaisesRegex(ValueError, "targets changed"):
                shard.main(["--index", "0", "--count", "1"])
            self.assertEqual(run.call_count, 1)

    def test_required_gate_requires_all_shards_even_after_cancellation(self):
        workflow = (Path(__file__).resolve().parents[1] / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        gate = workflow.split("  rust-gate:\n", 1)[1].split("  rust-windows:", 1)[0]
        for required in ['needs: rust', 'if: ${{ always() }}', 'RESULT: ${{ needs.rust.result }}',
                         'run: test "$RESULT" = success', 'name: Rust host-core format / lint / test']:
            self.assertIn(required, gate)
        self.assertIn('fail-fast: false', workflow)
        self.assertIn('--count ${{ strategy.job-total }}', workflow)
        self.assertNotIn('continue-on-error', gate)

    def test_invalid_cli_rejects_before_cargo(self):
        with patch.object(shard, "checked") as run, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                shard.main(["--index", "4", "--count", "4"])
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
