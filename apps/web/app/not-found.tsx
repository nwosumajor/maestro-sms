// The page for an address that does not exist, or for a record a page refuses
// with notFound() — which, by the 404-not-403 rule, includes one the reader may
// not see. So the wording must not say "it does not exist": only that it could
// not be found HERE.

import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { OopsScreen } from "@/components/shell/OopsScreen";

export default function NotFound() {
  return (
    <main className="grid min-h-[80vh] place-items-center">
      <OopsScreen
        code={404}
        lead="This page could not be found."
        actions={
          <Link href="/" className={buttonVariants()}>
            Go to the home page
          </Link>
        }
      >
        <p className="text-sm text-muted-foreground">
          The link may be mistyped or out of date, or this page is not available to your account.
        </p>
      </OopsScreen>
    </main>
  );
}
