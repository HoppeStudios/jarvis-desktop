"""One-shot reviewed deployment runner. Never quits or kills application processes."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time
from desktop_package import Deferred, digest, safe, save


def load_job(path, reviewed):
    path = safe(path)
    if digest(path) != reviewed:
        raise Deferred('Runner job review hash differs')
    job = json.loads(path.read_bytes())
    if set(job) != {'version', 'expiresNs', 'pins', 'steps'} or job['version'] != 1:
        raise Deferred('Unknown runner job')
    if not isinstance(job['expiresNs'], int) or not 0 < job['expiresNs'] - time.time_ns() <= 86400 * 10**9:
        raise Deferred('Expired or unbounded runner job')
    if not isinstance(job['pins'], dict) or not job['pins'] or not 0 < len(job['steps']) <= 16:
        raise Deferred('Missing reviewed inputs or bounded steps')
    for path, expected in job['pins'].items():
        if not Path(path).is_absolute() or len(expected) != 64:
            raise Deferred('Invalid pinned input')
    for step in job['steps']:
        if set(step) != {'argv', 'closed'} or type(step['closed']) is not bool:
            raise Deferred('Unknown runner step')
        argv = step['argv']
        if not isinstance(argv, list) or not argv or any(not isinstance(a, str) or '\0' in a for a in argv):
            raise Deferred('Invalid runner arguments')
        if argv[0] not in job['pins'] or not Path(argv[0]).is_absolute():
            raise Deferred('Executable is not reviewed')
    verify_pins(job)
    return job


def verify_pins(job):
    for path, expected in job['pins'].items():
        if digest(path) != expected:
            raise Deferred('Reviewed input changed')


class Runner:
    def __init__(self, job, job_hash, status, cancel, port, execute=None, sleep=time.sleep, now=time.time_ns):
        self.job, self.job_hash, self.status, self.cancel, self.port = job, job_hash, safe(status), safe(cancel), port
        self.execute = execute or self.launch
        self.sleep, self.now = sleep, now

    @staticmethod
    def launch(argv):
        # No shell, output/credentials never enter the receipt. No timeout-kill:
        # an in-flight mutation must finish or leave its own fail-closed receipt.
        return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).returncode

    def record(self, phase, index):
        save(self.status, {'version': 1, 'jobSha256': self.job_hash, 'phase': phase,
                           'step': index, 'pid': os.getpid(), 'updatedNs': self.now()})

    def check_stop(self, index):
        if self.cancel.exists():
            self.record('cancelled', index)
            return True
        if self.now() >= self.job['expiresNs']:
            self.record('expired', index)
            return True
        return False

    def run(self):
        lock = self.status.with_suffix('.runner.lock')
        # A leftover lock requires operator inspection. Never adopt/replay a job.
        with safe(lock).open('xb') as f:
            f.write(str(os.getpid()).encode()); f.flush(); os.fsync(f.fileno())
        try:
            if self.status.exists():
                return False  # Immutable prior outcome; never replay or overwrite it.
            for index, step in enumerate(self.job['steps']):
                self.record('waiting', index)
                while True:
                    if self.check_stop(index):
                        return False
                    verify_pins(self.job)
                    if not step['closed'] or self.port.closed() is True:
                        break
                    self.sleep(2)
                # Verify again after the last process observation. Mutation steps
                # must retain their own stronger closed-state checks and locks.
                if self.check_stop(index):
                    return False
                verify_pins(self.job)
                self.record('running', index)
                code = self.execute(step['argv'])
                if code != 0:
                    self.record('failed', index)
                    return False
            self.record('completed', len(self.job['steps']))
            return True
        except (OSError, ValueError, Deferred, subprocess.SubprocessError):
            # Do not replace a receipt from a different job.
            if not self.status.exists() or json.loads(self.status.read_bytes()).get('jobSha256') == self.job_hash:
                self.record('deferred', -1)
            raise
        finally:
            lock.unlink()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--job', type=Path, required=True)
    p.add_argument('--reviewed-sha256', required=True)
    args = p.parse_args()
    from desktop_windows import Windows
    job = load_job(args.job, args.reviewed_sha256)
    runner = Runner(job, args.reviewed_sha256, args.job.with_suffix('.status.json'),
                    args.job.with_suffix('.cancel'), Windows())
    return 0 if runner.run() else 2


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError, TypeError, Deferred, subprocess.SubprocessError):
        raise SystemExit('Deployment deferred. No application process was stopped; inspect the private receipts.')
