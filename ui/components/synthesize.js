// The "Synthesize L2 now" control shared by the Memory and State views.

import { api } from "../core/api.js";
import { actionButton, toast } from "../core/dom.js";
import { t } from "../core/i18n.js";
import { state } from "../core/state.js";

function synthesisModelOf(dreaming) {
    return dreaming?.stages?.synthesis?.effectiveModel ?? dreaming?.model ?? null;
}

/** Start an L2 synthesis for one project in the background. */
export function synthesizeButton(id, projectId, className = "btn small") {
    return actionButton(
        id,
        t("synthesizeNow"),
        async () => {
            await api("POST", "/api/dream", { projectId, synthesize: true, wait: false });
            toast(() => t("synthesisStarted"), "success");
        },
        {
            className,
            unavailable: () =>
                Boolean(
                    !projectId ||
                    state.status?.daemon?.busy ||
                    !synthesisModelOf(state.status?.dreaming),
                ),
            unavailableTitle: () => {
                if (!synthesisModelOf(state.status?.dreaming)) return t("noModelNotice");
                if (state.status?.daemon?.busy) return t("dreamingActive");
                return null;
            },
        },
    );
}
