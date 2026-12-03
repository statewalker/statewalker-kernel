// The fragment's own files. `fragment.jsonc` and `fragment.client.jsonc` at the package root are
// the same documents as written on disk (a test keeps them equal), so the folder is the fragment
// and the host gets its archive without reading files.
import type { FragmentFiles } from "@statewalker/kernel.core";

/** The fragment's id (a core fragment: the reserved `system.` prefix). */
export const SYSTEM_FRAGMENTS_ID = "system.fragments";

/** The manager view's identity on system.workbench's `views` point. */
export const FRAGMENTS_VIEW = `${SYSTEM_FRAGMENTS_ID}/fragments`;

/** The command an agent proposes an install with: it always asks the user, then the consent screen. */
export const PROPOSE_INSTALL_COMMAND = `${SYSTEM_FRAGMENTS_ID}/propose-install`;

const KERNEL_SCHEMAS = "./node_modules/@statewalker/kernel.core/schemas";

/** The archive the kernel installs as a core fragment. */
export const systemFragmentsArchive: FragmentFiles = {
  "fragment.jsonc": JSON.stringify({
    $schema: `${KERNEL_SCHEMAS}/fragment.v1.schema.json`,
    id: SYSTEM_FRAGMENTS_ID,
    version: "0.1.0",
    name: "Fragments",
    description:
      "The fragment manager: install with the user's consent, enable, disable, retry and remove.",
    engines: { platform: "*" },
    aspects: { client: {} },
  }),
  "fragment.client.jsonc": JSON.stringify({
    $schema: `${KERNEL_SCHEMAS}/fragment-aspect.v1.schema.json`,
    extensions: [
      {
        point: "views",
        data: { id: "fragments", title: "Fragments" },
        reference: { module: "./index.js", export: "FragmentsView" },
      },
      {
        point: "activitybar",
        data: { id: "fragments", title: "Fragments", order: 900, view: FRAGMENTS_VIEW },
      },
      {
        point: "commands",
        data: {
          operation: {
            operationId: "propose-install",
            summary: "Propose installing a fragment the app offers",
            description:
              "Asks the user, always, then shows the fragment's consent screen; the user installs it or declines. Answers how it ended.",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id"],
                    additionalProperties: false,
                    properties: {
                      id: { type: "string", minLength: 1, maxLength: 256 },
                      reason: { type: "string", maxLength: 500 },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "How the proposal ended",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["outcome"],
                      additionalProperties: false,
                      properties: { outcome: { enum: ["installed", "declined", "unavailable"] } },
                    },
                  },
                },
              },
            },
          },
          exposures: { agent: { action: "admin", ask: "always" } },
        },
        reference: { module: "./index.js", export: "proposeInstall" },
      },
    ],
  }),
};
