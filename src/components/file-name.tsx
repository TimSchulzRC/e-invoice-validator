import { cn } from "@/lib/utils";

/** Characters kept before the extension when a name is cut, as in Finder: "Rechnung_Lie…r_2024.pdf". */
const KEEP_BEFORE_EXTENSION = 6;

/**
 * A file or folder name that, when it does not fit, loses characters in the middle, so its start and
 * its extension stay visible. The full name shows on hover.
 */
export function FileName({ name }: { name: string }) {
  // Code points, so the cut never splits an emoji.
  const chars = Array.from(name);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 10 ? Array.from(name.slice(dot)).length : 0;
  // In a short name the end is just the extension, so the start is not down to a letter or two.
  const stem = chars.length - extension;
  const cut = stem - KEEP_BEFORE_EXTENSION >= 3 ? stem - KEEP_BEFORE_EXTENSION : stem;
  if (cut === chars.length) {
    return (
      <span className="truncate" title={name}>
        {name}
      </span>
    );
  }
  // The start gives way first, down to a few characters and the ellipsis (only for a start that is wider
  // than that anyway, else the minimum would leave a gap). Where even that is too wide,
  // the end loses characters from its front, so the extension stays. Both halves keep their spaces: a
  // space at the end of the start would otherwise vanish. Screen readers get the name in one piece.
  return (
    <span className="flex min-w-0 overflow-hidden" title={name}>
      <span className="sr-only">{name}</span>
      <span aria-hidden className={cn("shrink-[1000] overflow-hidden text-ellipsis whitespace-pre", cut >= 5 && "min-w-[3ch]")}>
        {chars.slice(0, cut).join("")}
      </span>
      <span aria-hidden className="flex min-w-0 justify-end overflow-hidden">
        <span className="whitespace-pre">{chars.slice(cut).join("")}</span>
      </span>
    </span>
  );
}
