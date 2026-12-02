/**
 * Profile photos made with AI: restyle your own photo, or describe a new one. The prompts are ours;
 * a description the owner types is added to them and checked like any other text.
 */
export const AI_PHOTO_STYLES = [
  { id: "illustration", name: "Illustration", prompt: "a clean, friendly flat vector illustration with bold shapes and soft colors" },
  { id: "watercolor", name: "Watercolor", prompt: "a soft watercolor painting on textured paper" },
  { id: "cartoon-3d", name: "3D cartoon", prompt: "a polished 3D animated movie character render with soft studio lighting" },
  { id: "pop-art", name: "Pop art", prompt: "bold pop art with halftone dots and bright flat colors" },
  { id: "sketch", name: "Pencil sketch", prompt: "a detailed graphite pencil sketch on white paper" },
  { id: "studio", name: "Studio portrait", prompt: "a professional studio headshot with soft lighting and a plain background" },
] as const;
export type AiPhotoStyle = (typeof AI_PHOTO_STYLES)[number]["id"];
export const AI_PHOTO_STYLE_IDS = AI_PHOTO_STYLES.map((s) => s.id) as [AiPhotoStyle, ...AiPhotoStyle[]];

export const AI_PHOTO_DESCRIPTION_MAX = 300;

/** The prompt sent to the image model. Restyles keep the person and change the look; new photos follow the description. */
export function aiPhotoPrompt(style: AiPhotoStyle, description?: string): string {
  const look = AI_PHOTO_STYLES.find((s) => s.id === style)!.prompt;
  const subject = description?.trim();
  const safe = "Family friendly, fully clothed, no text, no logos, no watermark.";
  return subject
    ? `A square profile picture of ${subject}, as ${look}. Centered, head and shoulders. ${safe}`
    : `Redraw the person in this photo as ${look}. Keep their face, hair, expression and pose recognizable. Square profile picture, centered. ${safe}`;
}
