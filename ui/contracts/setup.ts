/** The first durable Setup checkpoint. */
export interface SetupDraft {
  stage: "started";
}

/** Project the exact supported checkpoint and reject unexpected fields. */
export function setupDraft(value: unknown): SetupDraft | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !("stage" in value) ||
    value.stage !== "started"
  ) {
    return undefined;
  }
  return { stage: value.stage };
}
