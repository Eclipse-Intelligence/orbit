"use client";

import { useRef, useState } from "react";
import Asset from "@/components/_ui/asset";
import Button from "@/components/_ui/button";
import Field from "@/components/_ui/field";
import { LOGO_MAX_LENGTH } from "@/lib/proposals/model";

async function logoPng(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const vector = file.type === "image/svg+xml";
    const width = image.naturalWidth || 800;
    const height = image.naturalHeight || 240;
    const scale = Math.min(vector ? Infinity : 1, 800 / width, 240 / height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function BusinessLogoField({
  logo,
  company,
  canEdit,
  error,
  onChange,
  onError,
}: {
  logo: string | null;
  company: string;
  canEdit: boolean;
  error?: string;
  onChange: (logo: string | null) => void;
  onError: (message: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);

  async function pick(file: File | undefined) {
    if (input.current) input.current.value = "";
    if (!file) return;
    setReading(true);
    try {
      const png = await logoPng(file);
      if (png.length > LOGO_MAX_LENGTH) onError("That logo is too large. Use a simpler or smaller image.");
      else onChange(png);
    } catch {
      onError("That file couldn't be read as an image. Use a PNG, JPEG or SVG.");
    } finally {
      setReading(false);
    }
  }

  return (
    <Field label="Logo" htmlFor="business-logo" error={error} hint={canEdit ? "Use a PNG or SVG made for a white background." : undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex h-14 w-44 items-center max-sm:w-36 rounded-lg bg-white px-3 shadow-[0_0_0_1px_var(--input)]">
          {logo ? (
            <Asset type="image" src={logo} alt={company ? `${company} logo` : "Logo"} width={4} height={1} fit="contain" mediaClassName="object-left" unoptimized className="h-9 w-full" />
          ) : (
            <span className="caption-style text-[#6b6b6b]">No logo</span>
          )}
        </span>
        <input
          ref={input}
          id="business-logo"
          type="file"
          accept="image/png,image/jpeg,image/svg+xml,image/webp"
          className="sr-only"
          tabIndex={-1}
          disabled={!canEdit}
          aria-describedby={error ? "business-logo-error" : canEdit ? "business-logo-hint" : undefined}
          onChange={(event) => void pick(event.target.files?.[0])}
        />
        {canEdit && (
          <>
            <Button variant="secondary" size="sm" type="button" disabled={reading} onClick={() => input.current?.click()}>
              {logo ? "Change" : "Upload"}
              <span className="sr-only"> logo</span>
            </Button>
            {logo && (
              <Button variant="ghost" size="sm" type="button" onClick={() => onChange(null)}>
                Remove<span className="sr-only"> logo</span>
              </Button>
            )}
          </>
        )}
      </div>
    </Field>
  );
}
