import { useCallback, useEffect, useRef, useState } from "react";
import { IPC, type JarvisPhonePairing, type JarvisPhoneStatus } from "@pi-desktop/shared";
import { invoke } from "../../voice/live/live-voice-api";

/** Mounted settings own their transient pairing link; never persisted in app settings. */
export function useJarvisPhone() {
  const [status, setStatus] = useState<JarvisPhoneStatus | null>(null);
  const [pairing, setPairing] = useState<JarvisPhonePairing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const mounted = useRef(false);
  const mutation = useRef(false);
  const revision = useRef(0);
  const pairRequest = useRef<{ requestId: string; expectedOwnerId: string } | null>(null);
  const owner = useRef<string | null>(null);
  const pollRevision = useRef(0);

  const refresh = useCallback(async () => {
    const expected = revision.current;
    const poll = ++pollRevision.current;
    try {
      const value = await invoke<JarvisPhoneStatus>(IPC.invoke.jarvisPhoneStatus);
      if (!mounted.current || revision.current !== expected || poll !== pollRevision.current) return;
      const changedOwner = owner.current !== value.ownerId;
      if (changedOwner) pairRequest.current = null;
      owner.current = value.ownerId;
      setStatus(value); setError(false);
      setPairing(current => !changedOwner && current && current.expiresAt === value.pairingExpiresAt && current.expiresAt > Date.now() ? current : null);
    } catch {
      if (mounted.current && revision.current === expected && poll === pollRevision.current) {
        setStatus(null); setPairing(null); setError(true);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => { if (!mutation.current) void refresh(); }, 5000);
    return () => { mounted.current = false; revision.current++; clearInterval(timer); pairRequest.current = null; };
  }, [refresh]);
  useEffect(() => {
    if (!pairing) return;
    const timer = setTimeout(() => {
      setPairing(null); pairRequest.current = null;
    }, Math.max(0, pairing.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pairing]);

  const pair = async () => {
    if (mutation.current || pairing || !status) return;
    mutation.current = true;
    const expected = ++revision.current;
    setBusy(true); setError(false);
    pairRequest.current ??= { requestId: crypto.randomUUID(), expectedOwnerId: status.ownerId };
    try {
      const request = pairRequest.current;
      const value = await invoke<JarvisPhonePairing>(IPC.invoke.jarvisPhonePair, request);
      if (!mounted.current || revision.current !== expected) return;
      // A successful but delayed receipt is not proof its code is still usable.
      const observed = await invoke<JarvisPhoneStatus>(IPC.invoke.jarvisPhoneStatus);
      if (!mounted.current || revision.current !== expected) return;
      owner.current = observed.ownerId;
      setStatus(observed);
      pairRequest.current = null;
      setPairing(observed.ownerId === request.expectedOwnerId && value.requestId === request.requestId &&
        observed.pairingExpiresAt === value.expiresAt && value.expiresAt > Date.now() ? value : null);
    } catch (error) {
      if (mounted.current && revision.current === expected) {
        setError(true);
        // A lost reply retries the same id; a conclusive expired/used receipt may create a new code next click.
        if (error && typeof error === "object" && "code" in error) {
          if (error.code === "JARVIS_PHONE_CONFLICT" || error.code === "JARVIS_PHONE_OWNER_CHANGED") pairRequest.current = null;
          if (error.code === "JARVIS_PHONE_OWNER_CHANGED") { setStatus(null); setPairing(null); }
        }
      }
    } finally {
      mutation.current = false;
      if (mounted.current && revision.current === expected) setBusy(false);
    }
  };
  const revoke = async (deviceId: string) => {
    if (mutation.current || !status) return;
    mutation.current = true;
    const expected = ++revision.current;
    setBusy(true); setError(false);
    try {
      await invoke(IPC.invoke.jarvisPhoneRevoke, { requestId: crypto.randomUUID(), deviceId, expectedOwnerId: status.ownerId });
      if (mounted.current && revision.current === expected) await refresh();
    } catch {
      if (mounted.current && revision.current === expected) setError(true);
    } finally {
      mutation.current = false;
      if (mounted.current && revision.current === expected) setBusy(false);
    }
  };
  return { status, pairing, busy, error, pair, revoke, refresh };
}
