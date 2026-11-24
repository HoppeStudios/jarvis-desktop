"""Reviewed closed-process Desktop package replacement; no process termination.

An absent app/Host is required. This is not an idle-only quit API or an app lease.
Executable deny-sharing locks protect normal installed launch entry points during
replacement. An interrupted stage leaves a non-executable main entry until exact
plan recovery; it never restores a backup installation.
"""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import stat
import time

MAIN = 'PI-Desktop.exe'
HOST = 'resources/bin/pi-desktop-host-core.exe'
REQUIRED = {MAIN, HOST, 'resources/app.asar'}
SENTINEL = b'Pi Desktop reviewed deployment incomplete. Resume the exact reviewed plan.\r\n'

class Deferred(RuntimeError):
    pass

def safe(path):
    path = Path(os.path.abspath(path))
    for item in (path, *path.parents):
        if item.exists():
            info = item.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
                raise Deferred('Reparse points are not deployment targets')
            if item == path and item.is_file() and info.st_nlink != 1:
                raise Deferred('Hard-linked payload refused')
    return path

def digest(path):
    h = hashlib.sha256()
    with safe(path).open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode('utf-8')

def save(path, value):
    path = safe(path)
    data = canonical(value)
    temp = path.with_name(path.name + '.write.tmp')
    if temp.exists():
        previous = json.loads(safe(temp).read_bytes())
        # Timestamp-only differences are our same pending write, not foreign data.
        stable = lambda v: {k: x for k, x in v.items() if k != 'updatedNs'}
        if not isinstance(previous, dict) or stable(previous) != stable(value):
            raise Deferred('Unrecognized interrupted receipt')
        if 'updatedNs' in value and type(previous.get('updatedNs')) is not int:
            raise Deferred('Invalid interrupted receipt timestamp')
    else:
        with temp.open('xb') as f:
            f.write(data); f.flush(); os.fsync(f.fileno())
    os.replace(temp, path)

def inventory(root):
    root = safe(root)
    result = {}
    for directory, dirs, files in os.walk(root, onerror=lambda e: (_ for _ in ()).throw(e)):
        for name in dirs:
            safe(Path(directory) / name)
        for name in files:
            p = safe(Path(directory) / name)
            result[p.relative_to(root).as_posix()] = digest(p)
    if not REQUIRED.issubset(result):
        raise Deferred('Complete Desktop/Host/ASAR package required')
    return result

def make_plan(source, destination):
    source, destination = safe(source), safe(destination)
    if source == destination or source in destination.parents or destination in source.parents:
        raise Deferred('Source and installation must be independent')
    payload = inventory(source)
    before = {}
    for name in payload:
        p = safe(destination / name)
        before[name] = digest(p) if p.exists() else None
    if any(before[k] is None for k in REQUIRED):
        raise Deferred('Existing complete installation required')
    entries = {}
    for name in (MAIN, HOST):
        path = destination / name
        with path.open('rb') as f:
            entries[name] = {'size': path.stat().st_size, 'prefix': f.read(len(SENTINEL)).hex()}
    return dict(version=1, source=str(source), destination=str(destination), payload=payload,
                before=before, entries=entries, createdNs=time.time_ns())

def load_plan(path, reviewed):
    data = safe(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != reviewed:
        raise Deferred('Explicit reviewed plan hash mismatch')
    plan = json.loads(data)
    if set(plan) != {'version','source','destination','payload','before','entries','createdNs'} or plan['version'] != 1:
        raise Deferred('Unknown deployment plan')
    if set(plan['before']) != set(plan['payload']) or not REQUIRED.issubset(plan['payload']):
        raise Deferred('Incomplete deployment manifest')
    for name in plan['payload']:
        p = Path(name)
        if p.is_absolute() or '..' in p.parts or '\\' in name or ':' in name:
            raise Deferred('Payload path escaped installation')
        if not isinstance(plan['payload'][name], str) or len(plan['payload'][name]) != 64:
            raise Deferred('Invalid payload hash')
    if set(plan['entries']) != {MAIN, HOST}:
        raise Deferred('Missing entry-point recovery evidence')
    for entry in plan['entries'].values():
        if set(entry) != {'size', 'prefix'} or type(entry['size']) is not int or entry['size'] < 1:
            raise Deferred('Invalid entry-point recovery evidence')
        if len(bytes.fromhex(entry['prefix'])) != min(entry['size'], len(SENTINEL)):
            raise Deferred('Invalid entry-point recovery prefix')
    if inventory(plan['source']) != plan['payload']:
        raise Deferred('Reviewed package changed')
    return plan

def recover_receipt(path, identity_key, identity, phases):
    path = safe(path)
    temp = safe(path.with_name(path.name + '.write.tmp'))
    if not temp.exists(): return
    pending = json.loads(temp.read_bytes())
    required = {'version', identity_key, 'phase', 'updatedNs'}
    if (not isinstance(pending, dict) or set(pending) != required or pending['version'] != 1
            or pending[identity_key] != identity or pending['phase'] not in phases
            or type(pending['updatedNs']) is not int):
        raise Deferred('Unrecognized interrupted receipt')
    if path.exists():
        current = json.loads(path.read_bytes())
        if current.get(identity_key) != identity or current.get('phase') not in phases:
            raise Deferred('Interrupted receipt conflicts with existing outcome')
    os.replace(temp, path)


def recognized_entry_partial(path, source, entry, old_hash):
    data = path if isinstance(path, bytes) else safe(path).read_bytes()
    # A source-prefix write on a sentinel is recognized, not arbitrary new bytes.
    with safe(source).open('rb') as f:
        prefix = f.read(len(data))
    if data and len(prefix) == len(data) and data == prefix:
        return True
    for count in range(1, min(len(data), len(SENTINEL)) + 1):
        if data[:count] == prefix[:count] and data[count:] == SENTINEL[count:]:
            return True
    # Initial sentinel writes can leave the old executable tail. Reconstruct
    # only its overwritten public prefix and verify the entire reviewed preimage.
    old_prefix = bytes.fromhex(entry['prefix'])
    for count in range(1, min(len(data), len(SENTINEL)) + 1):
        if data[:count] != SENTINEL[:count] or len(data) != max(entry['size'], count):
            continue
        restored = bytearray(data[:entry['size']])
        restored[:min(count, entry['size'])] = old_prefix[:min(count, entry['size'])]
        if hashlib.sha256(restored).hexdigest() == old_hash:
            return True
    return False


def recognized_temp_prefix(path, source):
    with safe(path).open('rb') as partial, safe(source).open('rb') as original:
        while True:
            chunk = partial.read(1024 * 1024)
            if not chunk: return True
            if original.read(len(chunk)) != chunk: return False


def require_closed(port):
    if port.closed() is not True:
        raise Deferred('Desktop/Host/related activity active or unknown')

def verify_bytes(plan):
    root = safe(plan['destination'])
    for name, expected in plan['payload'].items():
        if digest(root / name) != expected:
            raise Deferred('Installed payload differs')

class Deployment:
    def __init__(self, plan, plan_hash, receipt, port):
        self.plan, self.plan_hash, self.receipt, self.port = plan, plan_hash, safe(receipt), port
        self.root, self.source = safe(plan['destination']), safe(plan['source'])

    def write_receipt(self, phase):
        save(self.receipt, dict(version=1, planSha256=self.plan_hash, phase=phase, updatedNs=time.time_ns()))

    def apply(self):
        require_closed(self.port)
        if inventory(self.source) != self.plan['payload']:
            raise Deferred('Source package changed')
        recover_receipt(self.receipt, 'planSha256', self.plan_hash, ('staging', 'installed-unverified'))
        pending = self.receipt.exists()
        if pending:
            receipt = json.loads(self.receipt.read_bytes())
            if receipt.get('planSha256') != self.plan_hash or receipt.get('phase') not in ('staging','installed-unverified'):
                raise Deferred('Receipt belongs to a different plan or phase')
        sentinel_hash = hashlib.sha256(SENTINEL).hexdigest()
        for name, old in self.plan['before'].items():
            p = safe(self.root / name)
            actual = digest(p) if p.exists() else None
            allowed = {old} if not pending else {old, self.plan['payload'][name]}
            if pending and name in (MAIN, HOST): allowed.add(sentinel_hash)
            if actual not in allowed:
                if not (pending and name in (MAIN, HOST) and recognized_entry_partial(
                        p, self.source / name, self.plan['entries'][name], old)):
                    raise Deferred('Installed preimage changed; no adoption')
        self.port.scan(self.source)
        require_closed(self.port)
        with contextlib.ExitStack() as stack:
            # A live image cannot be opened deny-sharing. Locks remain held until
            # all payload hashes are verified and the receipt is persisted.
            locked = {name: stack.enter_context(self.port.exclusive(self.root / name)) for name in (MAIN, HOST)}
            require_closed(self.port)
            for name, stream in locked.items():
                stream.seek(0)
                entry_bytes = stream.read()
                current = hashlib.sha256(entry_bytes).hexdigest()
                allowed = {self.plan['before'][name]}
                if pending: allowed |= {self.plan['payload'][name], sentinel_hash}
                if current not in allowed and not (pending and recognized_entry_partial(
                        entry_bytes, self.source / name, self.plan['entries'][name], self.plan['before'][name])):
                    raise Deferred('Entry-point bytes changed before locking')
            self.write_receipt('staging')
            published = [False]
            def fail_closed():
                if not published[0]:
                    stream = locked[MAIN]
                    stream.seek(0); stream.write(SENTINEL); stream.truncate()
                    stream.flush(); os.fsync(stream.fileno())
            stack.callback(fail_closed)
            for stream in locked.values():
                stream.seek(0); stream.write(SENTINEL); stream.truncate(); stream.flush(); os.fsync(stream.fileno())
            for name, expected in self.plan['payload'].items():
                if name in locked: continue
                self.port.checkpoint(name)
                source = safe(self.source / name)
                if digest(source) != expected: raise Deferred('Source changed during staging')
                destination = safe(self.root / name)
                destination.parent.mkdir(parents=True, exist_ok=True)
                temp = safe(destination.with_name(destination.name + '.pi-deploy.tmp'))
                if temp.exists():
                    if digest(temp) != expected:
                        if not pending or not recognized_temp_prefix(temp, source):
                            raise Deferred('Unknown temporary payload')
                        temp.unlink()  # Exact interrupted new-payload prefix only.
                if not temp.exists():
                    with source.open('rb') as src, temp.open('xb') as out:
                        for chunk in iter(lambda: src.read(1024*1024), b''): out.write(chunk)
                        out.flush(); os.fsync(out.fileno())
                if digest(temp) != expected: raise Deferred('Staged payload hash mismatch')
                os.replace(temp, destination)
            # Publish Host then main while both are still locked. No normal
            # installed launch can observe a partially replaced package.
            for name in (HOST, MAIN):
                with safe(self.source / name).open('rb') as src:
                    stream = locked[name]; stream.seek(0)
                    for chunk in iter(lambda: src.read(1024*1024), b''): stream.write(chunk)
                    stream.truncate(); stream.flush(); os.fsync(stream.fileno())
                stream.seek(0)
                if hashlib.sha256(stream.read()).hexdigest() != self.plan['payload'][name]:
                    raise Deferred('Locked entry-point verification failed')
            for name, expected in self.plan['payload'].items():
                if name not in locked and digest(self.root / name) != expected:
                    raise Deferred('Installed resources changed before publication')
            self.write_receipt('installed-unverified')
            published[0] = True
        verify_bytes(self.plan)
        return {'phase':'installed-unverified','filesVerified':len(self.plan['payload'])}

    def complete(self):
        receipt = json.loads(self.receipt.read_bytes())
        if receipt.get('planSha256') != self.plan_hash or receipt.get('phase') != 'installed-unverified':
            raise Deferred('Exact applied plan required before health')
        verify_bytes(self.plan)
        health = self.port.health(self.plan)
        if health is not True: raise Deferred('Fresh installed generation/version/Host health unknown')
        verify_bytes(self.plan)
        self.write_receipt('verified')
        return {'phase':'verified','filesVerified':len(self.plan['payload'])}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', choices=['Inspect','Apply','Verify'])
    parser.add_argument('--plan',type=Path,required=True)
    parser.add_argument('--reviewed-sha256')
    parser.add_argument('--source',type=Path)
    args=parser.parse_args()
    destination=Path(os.environ['LOCALAPPDATA'])/'Programs/PI-Desktop'
    from desktop_windows import Windows
    if args.stage=='Inspect':
        if args.plan.exists() or args.source is None: raise Deferred('New plan path and explicit source required')
        save(args.plan,make_plan(args.source,destination))
        print(json.dumps({'state':'review-required','planSha256':digest(args.plan)})); return
    plan=load_plan(args.plan,args.reviewed_sha256)
    if safe(plan['destination'])!=safe(destination): raise Deferred('Only existing fixed user installation is supported')
    port=Windows()
    deployment=Deployment(plan,args.reviewed_sha256,args.plan.with_suffix('.receipt.json'),port)
    print(json.dumps(deployment.apply() if args.stage=='Apply' else deployment.complete()))

if __name__=='__main__':
    try: main()
    except (Deferred,OSError,ValueError,KeyError,TypeError):
        raise SystemExit('Deployment deferred; no existing process was stopped. Inspect the exact reviewed plan/receipt.')
