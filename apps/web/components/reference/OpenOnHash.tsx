"use client";

import { useEffect } from "react";

/**
 * Opens the collapsed <details> holding the row a link jumped to. A route chip
 * links to "#r-get-…", which sits inside a module's collapsed "All N routes"
 * table; Chrome opens it on its own, not every browser does, and a jump to a
 * hidden row lands on nothing.
 */
export function OpenOnHash() {
  useEffect(() => {
    const open = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      if (!id) return;
      const el = document.getElementById(id);
      const details = el?.closest("details");
      // Only a row inside a CLOSED section needs help; any other target the
      // browser has already scrolled to, honouring its scroll margin.
      if (!el || !details || details.open) return;
      details.open = true;
      el.scrollIntoView({ block: "center" });
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
  return null;
}
