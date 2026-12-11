import { Rpc } from "@opencode/plugin/rpc"
import type { MissionSnapshot } from "./core.ts"

/**
 * RPC contract between the server part (state machine) and the TUI part
 * (panel). The snapshot travels as a JSON string: the state shape is owned
 * by the server and evolves independently of this transport contract.
 */
export const AutoWorking = Rpc.define({
  id: "auto-working",
  methods: {
    getSnapshot: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, compact: { type: "boolean" } },
        required: [],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { snapshotJson: { type: "string" } },
        required: ["snapshotJson"],
        additionalProperties: false,
      },
    },
    clearSession: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
    },
  },
})

export type { MissionSnapshot }
export default AutoWorking
