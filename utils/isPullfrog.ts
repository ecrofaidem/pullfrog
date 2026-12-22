export const REVIEW_APPS = ["prfrog", "pullfrog", "pullfrogdev"];

export function isPullfrog(actor: string | null | undefined): boolean {
  return !!actor && REVIEW_APPS.includes(actor.toLowerCase().replace(/\[bot\]$/, ""));
}
