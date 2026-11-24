import type { TFunction } from "i18next";
import { Badge, Button, Textarea } from "../../../components/ui";
import { SettingsRow } from "../primitives";
import { useJarvisPhone } from "./use-jarvis-phone";

export function JarvisPhoneSettings({ t }: { t: TFunction }) {
  const phone = useJarvisPhone();
  return <section aria-label={t("jarvisPhone.title")}>
    <SettingsRow title={t("jarvisPhone.title")} description={t("jarvisPhone.detail")}>
      <Badge tone={phone.status?.active ? "success" : "neutral"}>
        {phone.status ? t(phone.status.active ? "jarvisPhone.connected" : "jarvisPhone.ready") : t("jarvisPhone.unavailable")}
      </Badge>
      <Button variant="secondary" disabled={phone.busy || !phone.status || Boolean(phone.pairing)} onClick={() => void phone.pair()}>
        {t("jarvisPhone.pair")}
      </Button>
      <Button variant="ghost" disabled={phone.busy} onClick={() => void phone.refresh()}>{t("jarvisPhone.refresh")}</Button>
    </SettingsRow>
    {phone.error && <p role="alert">{t("jarvisPhone.failed")}</p>}
    {phone.pairing && <div>
      <p>{t("jarvisPhone.scan")}</p>
      <img src={phone.pairing.qrDataUrl} width={240} height={240} style={{ maxWidth: "100%", height: "auto" }} alt={t("jarvisPhone.qr")} />
      <Textarea readOnly aria-label={t("jarvisPhone.link")} value={phone.pairing.link} rows={3} />
      <p>{t("jarvisPhone.expiry", { time: new Date(phone.pairing.expiresAt).toLocaleTimeString() })}</p>
    </div>}
    {phone.status && phone.status.devices.filter(device => !device.revoked).length === 0 && <p>{t("jarvisPhone.empty")}</p>}
    {phone.status?.devices.filter(device => !device.revoked).map(device =>
      <SettingsRow key={device.id} title={device.name}>
        <Button variant="ghost" disabled={phone.busy} aria-label={t("jarvisPhone.revokeNamed", { name: device.name })}
          onClick={() => void phone.revoke(device.id)}>{t("jarvisPhone.revoke")}</Button>
      </SettingsRow>)}
  </section>;
}
