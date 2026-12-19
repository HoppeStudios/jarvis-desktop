import { useTranslation } from "react-i18next";
import { Badge } from "../../components/ui";
import { useAppStore } from "../../stores/app-store";

type Props = { sessionId: string; project: string; projectTitle?: string };

export function RecentSessionLabel({ sessionId, project, projectTitle }: Props) {
  const { t } = useTranslation();
  const pending = useAppStore((state) => Boolean(state.pendingAsks[sessionId]?.length));
  if (pending) {
    return (
      <Badge className="thread-item-question">
        <span role="status">{t("askTool.actionRequired")}</span>
      </Badge>
    );
  }
  return <span className="thread-item-project" title={projectTitle}>{project}</span>;
}
