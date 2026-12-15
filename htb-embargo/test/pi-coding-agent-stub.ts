// Minimal runtime stub for vitest: index.ts only needs isToolCallEventType,
// which per the pi docs is a trivial toolName type guard. Production code
// keeps using the official helper from @earendil-works/pi-coding-agent.
export const isToolCallEventType = (name: string, event: any): boolean =>
  event?.toolName === name;