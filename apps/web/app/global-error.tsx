"use client";

// The last line: the ROOT LAYOUT itself threw. Next renders this INSTEAD of the
// layout, so it brings its own <html>/<body> and cannot rely on the app's
// stylesheet or fonts — hence inline styles, matching OopsScreen and the static
// nginx page (`infrastructure/server/maintenance/oops.html`).

import * as React from "react";

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  React.useEffect(() => {
    console.error("root error", error.digest ?? error.message);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          padding: 16,
          background: "#f4f7f9",
          color: "#0d2b40",
          fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
          textAlign: "center",
        }}
      >
        <main style={{ maxWidth: "36rem" }}>
          <div style={{ fontSize: "1.15rem", fontWeight: 700, letterSpacing: ".3em", color: "#4c8f3a" }}>ERROR</div>
          <h1
            style={{
              margin: ".25rem 0 .75rem",
              fontSize: "clamp(3.25rem, 15vw, 7rem)",
              lineHeight: 1,
              fontWeight: 800,
              letterSpacing: "-.03em",
              fontFamily: 'Georgia, "Times New Roman", serif',
              color: "#164a6d",
              overflowWrap: "anywhere",
            }}
          >
            Oooppsie!
          </h1>
          <p style={{ fontSize: "1.2rem", margin: "0 0 .5rem" }}>Unexpected error has occurred.</p>
          <p style={{ color: "#4d6473" }}>Nothing you have saved is affected.</p>
          {error.digest ? (
            <p style={{ color: "#4d6473", fontSize: ".8rem" }}>
              Reference <code>{error.digest}</code> — quote this if you report it.
            </p>
          ) : null}
          <button
            type="button"
            onClick={reset}
            style={{
              marginTop: "1.5rem",
              font: "inherit",
              fontWeight: 600,
              padding: ".7rem 1.6rem",
              border: 0,
              borderRadius: ".5rem",
              background: "#164a6d",
              color: "#fff",
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
