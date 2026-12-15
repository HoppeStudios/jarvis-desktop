/** Narrow authenticated local phone-transport administration; never contains the admin bearer. */
export type JarvisPhoneStatus = {
  version: 1;
  /** Opaque transport-instance binding, never the bearer itself. */
  ownerId: string;
  active: boolean;
  devices: Array<{ id: string; name: string; revoked: boolean }>;
  pairingExpiresAt: number | null;
};
export type JarvisPhonePairing = {
  requestId: string;
  link: string;
  qrDataUrl: string;
  expiresAt: number;
};
