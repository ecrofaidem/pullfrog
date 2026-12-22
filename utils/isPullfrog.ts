export const REVIEW_APPS = ["prfrog", "pullfrog", "pullfrogdev"];

export function isPullfrog(actor: string | null | undefined, type?: string | undefined): boolean {
  return (!type || type === "Bot") && !!actor && REVIEW_APPS.includes(actor.toLowerCase().replace(/\[bot\]$/, ""));
}
