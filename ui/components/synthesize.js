// The "Synthesize L2 now" control shared by the Memory and State views.

import { api } from "../core/api.js";
import { actionButton, toast } from "../core/dom.js";
import { t } from "../core/i18n.js";
import { state } from "../core/state.js";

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
                Boolean(!projectId || state.status?.daemon?.busy || !state.status?.dreaming?.model),
            unavailableTitle: () => {
                if (!state.status?.dreaming?.model) return t("noModelNotice");
                if (state.status?.daemon?.busy) return t("dreamingActive");
                return null;
            },
        },
    );
}
