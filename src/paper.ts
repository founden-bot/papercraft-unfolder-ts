/** The sheets a template is printed on, in millimetres. */
export type Paper = "a4" | "letter";
export const PAPERS: Record<Paper, { width: number; height: number; label: string }> = {
  a4: { width: 210, height: 297, label: "A4" },
  letter: { width: 215.9, height: 279.4, label: "US Letter" },
};

/** A page of your own in front of the pattern sheets (a cover, for example), as a JPEG. */
export interface PagePicture { jpeg: Uint8Array; width: number; height: number }
