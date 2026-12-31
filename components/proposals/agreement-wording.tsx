import { memo } from "react";
import { PublicNote } from "@/components/docs/static-note";

export default memo(function AgreementWording({ body }: { body: string }) {
  return (
    <div className="note-surface">
      <PublicNote body={body} />
    </div>
  );
});
