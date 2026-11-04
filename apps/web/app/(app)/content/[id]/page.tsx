import type { ForumPostDto, LmsContentDto, QuizAttemptResultDto, Serialized } from "@sms/types";
import Link from "next/link";
import { hasPermission } from "@/lib/permissions";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { apiGet, apiRefusal } from "@/lib/api";
import { AppShell } from "@/components/shell/AppShell";
import { LoadFailure } from "@/components/ui/load-failure";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { ContentDetail } from "@/components/lms/ContentDetail";
import { requireModule } from "@/lib/module-gate";
import { MODULES } from "@sms/types";

export const dynamic = "force-dynamic";

// One content item. The API decides what this caller may see: students/parents
// only reach PUBLISHED items and never receive quiz answer keys (stripped
// server-side). Forum posts are loaded for thread content. All affordances are
// re-checked by the API on submit.
export default async function ContentDetailPage({ params }: { params: { id: string } }) {
  const session = await auth();
  const user = session!.user;
  requireModule(user, MODULES.LMS);
  if (!hasPermission(user.permissions, "lms.content.read")) redirect("/dashboard");

  const content = await apiGet<Serialized<LmsContentDto>>(`/content/${params.id}`);
  // LOCKED is not MISSING: a pupil working through a module in order sees the
  // next item in their list, and is told what to finish — not that it may not
  // exist.
  const refusal = content === null ? await apiRefusal(`/content/${params.id}`) : null;
  const locked = refusal?.status === 409 ? refusal.message : null;

  const canQuiz = hasPermission(user.permissions, "lms.quiz.attempt");
  const canPost = hasPermission(user.permissions, "lms.forum.post");
  const isStaff = hasPermission(user.permissions, "lms.content.write");

  // THREE STATES, NOT TWO. `undefined` = not a thread, nothing to load;
  // `null` = a thread whose posts could not be read; an array = the posts.
  // This was `: null` for every non-thread item, so every lesson, material,
  // quiz and assignment carried a red "Forum posts could not be loaded" alert
  // about a discussion that does not exist.
  const forum: Serialized<ForumPostDto>[] | null | undefined =
    content?.type === "FORUM_THREAD"
      ? await apiGet<Serialized<ForumPostDto>[]>(`/content/${params.id}/forum`)
      : undefined;
  // A student who already attempted a quiz sees their (server re-graded) result
  // instead of the form. Staff don't have an attempt of their own.
  const priorResult =
    content?.type === "QUIZ" && canQuiz && !isStaff
      ? await apiGet<Serialized<QuizAttemptResultDto> | null>(`/content/${params.id}/quiz/me`)
      : null;

  return (
    <AppShell
      schoolName={user.schoolName}
      userName={user.name ?? "User"}
      active="classes"
      permissions={user.permissions}
    >
      <div className="space-y-6">
        {content === null && locked ? (
          <Alert variant="info">
            <AlertTitle>Not unlocked yet</AlertTitle>
            <AlertDescription>
              {locked} Items in this module open one after another, as you finish each one.
            </AlertDescription>
          </Alert>
        ) : content === null ? (
          <Alert variant="info">
            <AlertTitle>Not available</AlertTitle>
            <AlertDescription>
              This content doesn’t exist, isn’t published yet, or you don’t have
              access.
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <Link
              href={`/classes/${content.classId}/content`}
              className={buttonVariants({ size: "sm", variant: "outline" })}
            >
              ← Back to class content
            </Link>
            {content.type === "FORUM_THREAD" && forum === null && (
              <LoadFailure what="Forum posts">
                The discussion below will look empty — that is this page failing, not the class being quiet.
              </LoadFailure>
            )}
            <ContentDetail
              content={content}
              forum={forum ?? []}
              priorResult={priorResult ?? null}
              canQuiz={canQuiz}
              canPost={canPost}
              isStaff={isStaff}
            />
          </>
        )}
      </div>
    </AppShell>
  );
}
