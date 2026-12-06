"use client";

import { useId, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";

export function ConfirmedReply({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 py-2">
        <span className="text-ink-dim text-sm">Moderator-confirmed spam</span>
        <Button
          variant="chip"
          size="sm"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide reply" : "Show reply"}
        </Button>
      </div>
      <div id={id} hidden={!open}>
        {open ? children : null}
      </div>
    </>
  );
}
