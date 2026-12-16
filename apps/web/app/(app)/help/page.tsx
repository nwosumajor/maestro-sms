import { hasPermission } from "@/lib/permissions";
import { auth } from "@/lib/auth";
import { AppShell } from "@/components/shell/AppShell";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/shell/PageHeader";

export const dynamic = "force-dynamic";

// The application manual. ROLE-AWARE: each section is shown only to users whose
// permissions (and where flows are relationship-scoped, ROLES) make it relevant,
// so a parent never reads payroll instructions and a teacher isn't buried in
// operator material. Linked from the welcome email and the nav.
//
// ACCURACY RULE: every step names a real page in the left nav and describes the
// flow as ENFORCED by the API (maker-checker, approval chains, consent gates) —
// when a feature changes, update the matching guide in the same PR.

type Step = { title: string; body: string };

function Guide({ title, description, steps }: { title: string; description: string; steps: Step[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-3">
          {steps.map((s, i) => (
            <li key={s.title} className="flex gap-3 text-sm">
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                {i + 1}
              </span>
              <span>
                <span className="font-medium">{s.title}</span>
                <span className="block text-muted-foreground">{s.body}</span>
              </span>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

export default async function HelpPage() {
  const session = await auth();
  const user = session!.user;
  const can = (p: Parameters<typeof hasPermission>[1]) => hasPermission(user.permissions, p);
  const roles = user.roles ?? [];
  const is = (r: string) => roles.includes(r);
  // Module availability (nav-parity): null modules = older session, don't gate.
  const mod = (m: string) => !user.modules || user.modules.includes(m);

  const isStudent = is("student");
  const isParent = is("parent");
  const isTeacher = is("teacher") || is("head_teacher");
  const isLeadership = is("principal") || is("school_admin");
  const isStaffAdmin = can("rbac.manage") || (can("fee.manage") && isLeadership);
  const isPlatform = can("platform.tenants.read"); // owner OR delegated manager_admin

  return (
    <AppShell schoolName={user.schoolName} userName={user.name ?? "User"} active="help" permissions={user.permissions}>
      <div className="space-y-6">
        <PageHeader title={<>Help &amp; user guide</>} subtitle={<>The application manual, tailored to your role. Every action below lives in the left navigation.</>} />

        {/* Leadership-only: the long-form School Leader's Manual. Served from
            /manual behind the session gate — it documents real lockout and
            approval policy, so it is deliberately not public. */}
        {isLeadership && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">The School Leader&apos;s Manual</CardTitle>
              <CardDescription>
                The complete owner and principal handbook — your first 30 days, delegating roles, the
                approval rules behind every control, fees and subscription, and a term-by-term operating
                rhythm. Written to be read once and then kept for reference.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <a
                href="/manual"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                Open the manual
              </a>
              <p className="mt-3 text-xs text-muted-foreground">
                Opens in a new tab. Printable — most principals keep a copy on the desk for the first term.
              </p>
            </CardContent>
          </Card>
        )}

        {/* Staff: the Module & API reference — each module's processes step by
            step, mapped to the routes behind them. Families are not sent there;
            everything they do is on this page. */}
        {!isStudent && !isParent && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Module &amp; API reference</CardTitle>
              <CardDescription>
                For administrators, IT staff and anyone supporting the school: every module&apos;s roles and processes step by
                step, each step linked to the API routes it uses, with the permission each route needs and whether it asks for
                your password again. Generated from the system itself, so it is complete and current.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <a
                href="/reference"
                className="inline-flex items-center rounded-lg border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted"
              >
                Open the reference
              </a>
            </CardContent>
          </Card>
        )}

        <Guide
          title="The basics (everyone)"
          description="How the portal works, whatever your role."
          steps={[
            { title: "Navigation", body: "The left menu shows only what your role can use. Your school's enabled modules decide which sections exist — if something's missing, your school's plan doesn't include it yet." },
            { title: "A page your plan does not include", body: "Following a link or a bookmark to a module your school's plan does not include takes you to the dashboard with a note naming it — “… is not part of your school’s plan” — instead of an empty page whose buttons fail. A school administrator can upgrade the plan, or buy that one module as an add-on where it is sold separately, from Billing." },
            { title: "Notifications", body: "The Notifications page is your in-app inbox — payment receipts, absences, approvals, scholarship updates and announcements land there (and by email where configured)." },
            { title: "Working without a connection", body: "Registers, the scan desk, staff clock-in, score entry, pupil registration and CBT exams keep working when the connection drops, and sync on their own when it returns. See \u201cWorking offline\u201d below for what works, how to get ready, and the dos and don\u2019ts." },
            { title: "Your account", body: "On the Account page: change your password, enrol two-factor authentication (recommended for all staff), and add your phone number so the school can reach you by SMS or WhatsApp where enabled. Forgot your password? Use the link on the sign-in page — a one-time reset link is emailed to you." },
            // WHO CAN ACTUALLY UNLOCK IT. This said "until an administrator
            // reactivates it", and no administrator in a school can: the only
            // unlock route in the product is
            // `POST /operator/tenants/:schoolId/users/:userId/unlock`, gated on
            // `platform.user.unlock`, which only super_admin holds. There
            // is no school-side unlock anywhere. So a locked-out teacher asked
            // their own office, which had no button to press, and the sentence
            // was what sent them there.
            { title: "Security", body: "Sensitive actions ask you to re-confirm your password (step-up). Staff passwords expire every 30 days. Three wrong attempts (password or two-factor code) lock the account for 15 minutes, and each further lock is longer (30 minutes, then an hour). After ten, it stays locked until you reset your password with Forgot password (the link goes only to your own mailbox) — or, if you cannot receive that, only the platform operator can unlock it, so ask your school to contact support. Your school's own administrators cannot undo a lock. Never share your login." },
            { title: "Messages & calendar", body: "Messages is two-way: write to staff and read replies in one thread. Calendar shows school events for your audience." },
          ]}
        />


        <Guide
          title="Working offline — what works, and the dos and don’ts"
          description="Power cuts and network drops happen. These parts of the portal keep working on your device and sync by themselves when the connection returns."
          steps={[
            { title: "What keeps working offline", body: "Taking a class register (Attendance). The ID-card scan desk (Scan ID). Staff clock-in and clock-out, and the clock-in display on the kiosk screen. Entering scores in the Gradebook. Registering pupils one at a time (Admin → Import). Sitting a CBT or scholarship exam that you have already started. Reading the timetable and class lists. The bar at the top of the screen shows when something is waiting to sync, and Waiting to sync lists it." },
            { title: "What needs a connection — always", body: "Payments, refunds and anything to do with money; approvals of any kind; publishing results; starting a new exam; sending messages and announcements; changing settings. These are deliberately not offline: they need the school’s records as they are right now, and many need a second person." },
            { title: "Get ready each morning (the one habit that matters)", body: "While you are connected, open the pages you will need that day: the register, the scan desk, the gradebook class you are marking, the kiosk display. Opening them is what keeps a copy on your device. A copy lasts for the day (class lists 24 hours, the pages themselves 12 hours), so yesterday’s copy is not used. If you are offline and a page says its list was “not saved on this device”, it was not opened while connected today." },
            { title: "While you are offline", body: "Carry on as normal. What you record is kept on the device with the time it happened, and a small notice says so — “saved on this device”, or “No connection — saved on this device and sent when the connection returns”. Nothing is lost if the page closes: it is sent when you are next signed in on this device with a connection." },
            { title: "When the connection returns", body: "Everything waiting is sent automatically, oldest first, and each item is recorded exactly once however many times the device has to send it. It counts at the time it HAPPENED, not when it arrived: a pupil scanned at 07:40 is on time even if the scan reaches the school at noon. The same rules apply as online — a register in a term that has ended is still refused, and a clock-in is checked against the code that was on the display at that moment." },
            { title: "If something “needs attention”", body: "The school’s system refused it — for example a register for a term that has ended, or a mark somebody else changed while you were offline (you are shown both values, and yours is never silently overwritten). It has NOT been recorded. Open Waiting to sync, read the reason, put it right (or ask the office), then Send again or Dismiss. Nothing is ever dropped without you seeing it." },
            { title: "For principals and administrators: Admin \u2192 Offline sync", body: "Shows everything staff devices sent from their offline queue in the last 30 days: who sent it, what it was, when it was done on the device, when it arrived and how late, and whether it was saved. Use Refused to find work the system turned down, with its reason, then ask that person to open Sync on their own device. Only they can fix or resend it. It also lists anything stuck, and who last sent offline work. It cannot list work still waiting on a device, because the school has not received it yet. Read-only, and every look at it is recorded in the audit log." },
            { title: "CBT exams", body: "Start the paper while connected — the questions are downloaded when you press Start. After that, a dropped connection costs you nothing: each answer is kept on your device first and shows “saved on this device” until the school has it. The clock is the school’s, not your device’s: only answers given before time ends count. If time runs out (or you submit) with no connection, your paper closes on the device and is sent with your submission when the connection returns. The answer key never comes to your device, and answers that arrive late are shown to your teacher — never a penalty." },
            { title: "Shared devices (school office, labs, the gate)", body: "Sign out when you finish. Signing out removes the class lists and pages kept for offline use from the device; anything you recorded stays, and is only ever sent under YOUR name when you sign in there again — the next person can never send it as theirs. If the device is left idle it signs itself out the same way; press Continue on “Still there?” to keep working." },
            { title: "Do", body: "Open your pages each morning while connected. Keep working when the connection drops. Look at the bar at the top before you leave for the day, and make sure nothing is waiting. Read and resolve anything that “needs attention”. Use the device you started on until your work has synced. Let your device set its own date and time (automatic)." },
            { title: "Don’t", body: "Don’t use a private or incognito window, or clear the browser’s data, while work is waiting — that is where it is kept. Don’t change the device’s date or time by hand. Don’t leave work unsynced for long: gate scans and clock-ins older than seven days, and exam answers more than eight hours after the exam ended, can no longer be sent automatically — the office records them as a correction; a register older than seven days still arrives, but as a correction a senior must approve. Don’t publish results while marks are still waiting to sync (the portal stops you). Don’t expect payments, approvals or messages to work offline." },
          ]}
        />

        {isStudent && (
          <Guide
            title="Students — your school day"
            description="Learning, results and everything you can do yourself."
            steps={[
              { title: "If the connection drops during a CBT exam", body: "Keep going. Once you have started a paper, every answer is kept on your device and shows \u201csaved on this device\u201d until the school has it. The school\u2019s clock decides what counts, not your device\u2019s. If time runs out with no connection, your paper is closed on the device and sent as soon as there is a connection. Always START the exam while connected. See \u201cWorking offline\u201d." },
              { title: "Learn in your classes", body: "Classes → your class → Content, or My learning: lessons, materials, videos, quizzes and forums your teachers publish for the subjects you take. Everything you see has been approved by your head teacher and principal first. Quiz scores can count toward your continuous assessment." },
              { title: "Lesson videos and recordings", body: "A video is either an embedded YouTube or Vimeo link or a video your teacher uploaded, and a live class may have its recording attached afterwards. Press Play to watch in the page — the link is made for you at that moment and expires after a while, so if a video you left open stops loading, refresh the page and press Play again. Each viewing is recorded, as with any record about you. Recordings of live classes are removed at the end of the school year they were taught in." },
              { title: "When something new is published", body: "You get a “New lessons & materials” notification when a teacher publishes something for a class and subject you take, and a “Results published” notification when your term results are released." },
              { title: "Assessments & fair play", body: "Assessments lists your assignments and tests. Integrity monitoring only ever raises signals for a TEACHER to judge — nothing automatic ever punishes you. If you use assistive technology, ask your teacher for an exemption. A TIMED assessment starts when you press Start and its clock keeps running if you leave the page; when your time ends, what you have written is handed in as it stands, so nothing you saved is lost. If you are entitled to extra time, your teacher sets it and your own clock shows it." },
              { title: "Check your results", body: "Grades shows published scores and term results; pick your elective subjects there when your school opens subject selection (your choice goes to a teacher for approval). Report cards appear under Documents." },
              { title: "Your attendance, day by day", body: "Attendance: a calendar of the month, one square per day — green present, yellow late, red absent, grey for a school day nobody recorded, blue for an excused day, and a plain square for weekends, holidays and days outside term. Each square also carries a letter (P, L, A, E) and shows the details when you point at it, including the time you were scanned in at the gate. A grey day is not an absence: it means nobody recorded you that day \u2014 usually because no register was taken \u2014 and it is left out of your attendance figure. Use ‹ › to move between months." },
              { title: "Sit CBT exams", body: mod("cbt") ? "CBT exams lists computer-based tests published for you. THE WHOLE PAPER IS ON ONE PAGE and the numbered map at the top stays with you as you scroll, so you can jump to any question, see the clock and see how many are still to do from anywhere in the paper. “Go to first unanswered” finds the next gap. Answers save as you go — a question that did not save is marked and named, so re-choose it rather than assuming — and the sitting submits itself when time ends. Scholarship qualification exams appear here too." : "When your school enables the CBT module, computer-based tests appear under CBT exams with a server-controlled clock." },
              { title: "Apply for a scholarship", body: "Scholarships: when a platform scholarship is open, request it yourself with the detailed form (your reason is required; your grades, attendance and record attach automatically). It then goes to your class supervisor → your parent/guardian → the principal → the sponsor. You're notified at every stage; if you qualify, the exam date and how to sit it arrive in Notifications, and the best three candidates win." },
              { title: "Fees & documents", body: "Fees shows your invoices and payments; Documents holds your report cards, receipts and certificates as secure downloads." },
              { title: "Find your exam hall and seat", body: "Once your school has approved its exam timetable (you are sent a notice), Exams lists every exam scheduled for you with the hall, the time and your seat number — check it the day before so you walk straight to the right place." },
              { title: "Borrow from the library", body: mod("library") ? "Library: search the catalogue and see your loans and any fines. Return on time — fines are recorded against your account." : "When your school enables the Library module, your loans appear under Library." },
              { title: "Take part", body: "Tasks (work assigned to you), Polls (anonymous votes), Discussion (moderated topic groups) and Forms (school surveys) are yours to join. Discipline lets you file a complaint about a classmate or a teacher who teaches you — a person always reviews it, and nothing is ever automatic." },
            ]}
          />
        )}

        {isParent && (
          <Guide
            title="Parents & guardians — following your child"
            description="Everything about your children in one place, plus the approvals only you can give."
            steps={[
              { title: "Your children at a glance", body: "My children lists each linked child; open one for their profile, classes, attendance and results as teachers publish them. Analytics shows the same, summarised per child." },
              { title: "Each child's fees at a glance", body: "Fees shows a card for each of your children: what is owed and how much of it is overdue, the next bill due and by when, money you have paid that the school is still confirming (it is not counted as paid until they do), what reached their bills lately, and any credit they hold. A school that bills in more than one currency shows each currency on its own line \u2014 they are never added together. My children shows the same figures beside each child." },
              { title: "Something wrong with a bill?", body: "Open the bill and choose Report a problem with this bill — say what is wrong (the amount, a payment that does not show, a double charge, money you need back) and, if it is about one payment, pick it. The finance office is told straight away and answers on the same page; you are notified of every answer, can reply, and close it once you are satisfied. Fees → Your questions about fees lists them all." },
              { title: "Pay several bills in one go", body: "On a child's card choose Pay bills, tick the bills to pay (one currency at a time) and pay them all in one card payment. They are paid in the order shown, oldest due first, and each is marked paid when the payment arrives. If one of them was paid or cancelled in the meantime, the money it would have taken stays with the school as an overpayment and the finance office is told \u2014 contact them for a refund." },
              { title: "Pay fees from your phone", body: "Fees: open an invoice and pay the outstanding balance by card \u2014 or, where your country has it, by mobile money (M-Pesa, MTN MoMo or Airtel Money). Choose the provider, enter your number, and approve the prompt on your handset; the page waits for you rather than pretending it is done. If you are ever debited and the invoice still shows unpaid, do NOT pay again \u2014 it reconciles itself within the hour." },
              { title: "Or pay by card and bank transfer", body: "Fees: pay by card from your phone \u2014 or by ordinary bank transfer to your child's dedicated account number (shown on the invoice page once the school assigns it; transfers credit the oldest unpaid invoice automatically). The receipt (with the new balance) lands in Notifications and by email, and every posted payment has a downloadable receipt PDF. If the school sets a payment plan, the invoice page shows each part and its due date. Overpayments are flagged to the school's finance staff for refund." },
              { title: "Prepay when it suits you", body: "Pay ahead online with Top up in the credit panel on any of your child's invoices (only you, as a linked parent or guardian, or the pupil can — not school staff). It is applied for you automatically: first to any bill your child already owes, oldest first, and then to each new bill the moment the school issues it — so you are never sent a reminder for money you have already paid. Every email says how much credit was used and what is left. Paying ahead online opens once the school has registered its bank for settlement." },
              { title: "Approve scholarship requests", body: "Scholarships: when your child requests a scholarship (or their teacher applies for them), it reaches YOU after the class supervisor. Your approval is also your consent to share their academic record with the sponsor — nothing is submitted without it. You can also start an application for your child yourself. You're notified at every later stage, through to the award." },
              { title: "Absence alerts", body: "You're notified automatically the moment your child is marked absent or late on the register." },
              { title: "Your child's month at a glance", body: "Attendance: pick your child to see a calendar of the month — green present, yellow late, red absent, grey for a school day nobody recorded, blue for an excused day. The totals underneath give the attendance figure (present and late, over the days actually recorded) and how often they were on time. Grey days are ones the school recorded nothing for, never counted as absences. If your school scans pupils in at the gate, the time they arrived shows on each day." },
              { title: "New lessons and released results", body: "You see the lessons, materials and videos published for your child's classes, and you're notified twice over: “New lessons & materials” when a teacher publishes something for a subject your child takes, and “Results published” when the principal gives the final approval to release their term results. Both can be muted under Account → Notification preferences." },
              { title: "Bus & boarding-house alerts", body: "If your child rides the school bus, you're alerted the moment they board for pickup. For boarders, you're notified when an exeat (a pass to leave the boarding house) is approved, with the expected return time. These arrive in Notifications." },
              { title: "Book a meeting with a teacher", body: "Meetings shows the appointment slots teachers have opened. Pick one, choose which child it's about, and book — the teacher is notified straight away. You can cancel from the same page (so can they, and you'll be told)." },
              { title: "Your child's exam hall and seat", body: "Exams shows each child's upcoming exams with hall, time and seat number, as soon as the school has approved its exam timetable — you are sent a notice when it is." },
              // A CHANNEL SWITCH APPLIES TO EVERYTHING, including the notices
              // this used to say were "always sent". `allowedChannels` lets an
              // ESSENTIAL type ignore a category MUTE and then filters by the
              // channel toggles all the same — so a guardian who turns email off
              // gets no fee reminders by email. Said immediately after the
              // sentence about switching channels, "always sent" read as "these
              // reach you whatever you switch off", which is the one thing it
              // does not mean.
              { title: "Choose how we contact you", body: "Account → Notification preferences: switch email, SMS or WhatsApp on or off, and mute categories you don't need (announcements, fee reminders, grade publications…). Fee and security notices ignore category mutes — but switching a CHANNEL off silences everything on it, those included. Your in-app inbox always keeps every notice whatever you switch off." },
              { title: "Cross-school games consent", body: "If the school invites your child to a cross-school games event, it requires your explicit consent first — only a pseudonymous handle (never their name) is visible to other schools." },
              { title: "Message the school", body: "Messages: write to your child's teachers or the school office; replies appear in the same thread and in Notifications." },
              { title: "Applying for another child?", body: "The public Browse Schools directory lets you apply to any onboarded school online; you're notified when the school reviews it." },
            ]}
          />
        )}

        {isTeacher && (
          <Guide
            title="Teachers — daily work"
            description="The core teaching loop, plus the decisions only you can make."
            steps={[
              { title: "When the connection drops", body: "Registers and score entry keep working offline — open the register and the gradebook class you need once each morning while connected. What you record is kept on your device and sent automatically when the connection returns. A mark someone else changed meanwhile is refused with both values shown, never overwritten, and results cannot be published while marks are waiting to sync. See \u201cWorking offline\u201d." },
              { title: "Take the register", body: "Attendance → Take register for your class each morning. Guardians of absent or late students are notified automatically. \u201cToday\u201d means your school\u2019s calendar day, not the server\u2019s \u2014 so an evening register still files against the right date." },
              { title: "Fixing a register later", body: "Up to 7 days old you can correct it directly. Older than that, in the current term, your correction becomes a request a head teacher or administrator approves \u2014 the register records who physically looked at the room, so it is not silently rewritable. Once a term has ended its registers are locked for good, with or without approval." },
              { title: "Teach with the LMS", body: "Classes → your class → Content: create lessons (structured blocks), PDF materials, videos, quizzes, assignments and discussion forums. Tag each with a subject (and quizzes and assignments with a term) — the subject decides which pupils see it, and a tagged quiz or assignment's scores can flow into report-card continuous assessment. Leave the subject empty only for something meant for the whole class, such as a form-period notice. Content revisions are kept — you can revert to an earlier one, clone an item, or copy it to the other arms of the class." },
              { title: "Nothing reaches pupils until it is approved", body: "A new item is a DRAFT that only staff can see. Submit it for approval and it goes to a head teacher (or head of administration), then to the principal — two different people, neither of them you. Each can approve, send it back for revision with a comment, or reject it. Only a draft or an item sent back can be edited, or have its file added or replaced; once it is submitted it is frozen until the decision. When the principal approves it is PUBLISHED, and the pupils who take that subject, and their guardians, get a “New lessons & materials” notification." },
              { title: "Who sees what you publish", body: "A pupil sees an item when they are on the class's roll AND take its subject. If your school has not yet approved anyone's subject choices, every pupil in the class sees it, and the page says that is why. Guardians see what their own children see. Staff see drafts and items under review as well: the teachers of the class and the school's leadership, including the approvers." },
              { title: "Upload a video or a PDF", body: "A video is a YouTube or Vimeo link, OR an MP4 file you upload: choose “Upload an MP4” as the source, save the item, then open it and upload the file — up to 1.5 GB, so record at 720p (a two-hour 1080p recording will not fit and takes an hour to send on a school line). It cannot be submitted for approval until the file has arrived, so the head teacher and principal always watch exactly what pupils will. A material is a PDF of up to 25 MB, uploaded the same way. Every file is checked when it arrives — a file that is not really an MP4 or a PDF is refused, and you simply choose it again. Pupils watch in the page through a short-lived link, with no download button, and every viewing is recorded. A clone or a copy to another arm keeps the same file; to change it, upload a new one on the copy while it is a draft." },
              { title: "Live classes and their recordings", body: "Live classes: schedule a Zoom, Meet or Jitsi session for a class (and a subject, so only the pupils who take it are invited), take the attendance, then attach the recording as an MP4 of up to 1.5 GB. “Replace” swaps in a corrected recording — the old one stays playable until the new one has arrived and been checked, then it is deleted. “Remove recording” deletes it at once, including any copy held for fast playback, so a video that should not have been shared stops playing within minutes. Otherwise a recording is removed automatically at the end of the school year it was taught in." },
              { title: "Grade work and release results", body: "Grades: record marks per subject and term. The grading console keeps the rows you have not saved yet, “Save all” saves every changed row at once, and saving a mark sends only the parts you changed — a part you left alone keeps its stored value. Releasing a term's results goes to a head teacher, then the principal; when the principal gives the final approval, the pupils and their guardians get a “Results published” notification, and report cards are generated from the published marks plus attendance. If your school uses CBT exams, record the CBT grades BEFORE the term's results are published: recording them afterwards puts that subject back into draft, off every report card, until it is approved again." },
              { title: "Review integrity signals", body: "Assessments: cheating-detection raises signals (paste bursts, focus loss, similarity) for YOUR judgement — the system never punishes a student automatically. Grant exemptions for students using assistive technology. A TIMED assessment closes itself: when a pupil's time ends, whatever they had saved is handed in for them and the submission list marks it “time ran out”, so read it as possibly unfinished — it is never marked automatically. EXTRA TIME is granted on the pupil's page (Assessment accommodations), for every assessment or for one, separately from switching monitoring off; the list shows which pupils had it." },
              { title: "Author CBT exams", body: mod("cbt") ? "CBT exams: build question banks, then schedule timed exams that sample questions per sitting. Auto-marked scores are numbers for YOUR review — you decide what they mean. A bank can be renamed or MOVED to another subject afterwards (“Rename / move” on the bank): the subject decides who may edit it and which subject its exams are marked under, so a bank filed under the wrong one is worth correcting. Its questions move with it; marks already recorded do not change." : "When your school enables the CBT module you can author question banks and timed exams under CBT exams." },
              { title: "Decide scholarship requests", body: "Scholarships: requests from students in the class you supervise wait under “Awaiting your decision” — you are the FIRST stage of the approval chain (then guardian, then principal). You can also apply on behalf of any student you teach. Approve or reject with a note; everyone involved is notified." },
              { title: "Run class games", body: "Games: host a Live Quiz, Hangman or Typing Race for your class, or open a Class Race. Games only ever produce points and practice — never a grade or a record." },
              { title: "Your register is only yours to take", body: "Attendance shows the class you are FORM TEACHER of \u2014 that register is yours and nobody else\u2019s, and the classes you merely teach a subject to are not on that page (they are on Classes, labelled with what you teach there). Everyone starts Present; mark the exceptions and save. Nothing fills a register in for you if you forget: it stays outstanding, you are reminded each afternoon, and after 7 days the correction needs a senior\u2019s approval." },
              { title: "Your class's month, day by day", body: "Attendance: under your register, the month's register sheet — your pupils down the side, the days across, in the same colours as a pupil's own calendar, with each pupil's attendance and on-time figures at the end of the row. A day you did not take the register shows as a grey column, so you can see at a glance which days to fix (within 7 days directly; after that the correction goes for approval). You mark a pupil late on the register as before; if the school scans pupils in at the gate, a pupil scanned after the resumption time is marked late for you, with the time." },
              { title: "Write report-card remarks", body: "Open a student you teach → Report card & remarks: pick the term and write the class teacher's remark. It prints on the report card over a signature line under YOUR name — the head's remark is written by the principal or a school administrator, under theirs." },
              { title: "Rate skills and behaviour", body: "On the same pupil's record: twenty traits in four groups, each 1 to 5, entered in one go. Grades shows a per-class list of who still needs rating (“17 of 20”, not a tick) so a half-finished set is visible. They print beside the marks and are NEVER averaged into them." },
              { title: "Offer parent meeting slots", body: "Meetings: open time slots and parents book them for a chat about their child. You're notified on every booking and cancellation; withdraw a slot any time before it's booked." },
              { title: "See your week", body: "Timetable: switch between the class grid, BY TEACHER (your own week end to end) and BY ROOM. Your standing teaching load is shown alongside, and the grid prints." },
              { title: "Cover and invigilation duties", body: "If you're asked to cover a colleague's lesson while they're on leave, or to invigilate an exam, you're notified and it appears under Timetable and Exams respectively." },
              { title: "Your own HR", body: "Leave: apply for leave (it routes head → HR manager → principal and your balance updates on approval), see who's out, keep your personal and bank details current, and download your payslips." },
              { title: "Clock in \u2014 and out", body: "Leave \u2192 My attendance: type the code on the school\u2019s display to clock in, and type it again when you leave. Both halves matter \u2014 without a clock-out the day shows as \u201cstill in\u201d and no hours can be worked out. If nobody records anything for you, the evening close marks you absent, or on leave if an approved request covers the day." },
              { title: "Your own month", body: "Leave → My attendance by day: your month in the same colours — green present, yellow late, red absent, blue on leave — with your clock-in and clock-out times on each day. You are late when you clock in after the staff resumption time plus the grace, both set by the school." },
            ]}
          />
        )}

        {isStaffAdmin && (
          <Guide
            title="Getting started — school administrators"
            description="The recommended first-week setup order for a newly onboarded school."
            steps={[
              { title: "Prepare for power cuts and network drops", body: "Registers, the scan desk, clock-in, score entry, pupil registration and CBT exams work offline (see \u201cWorking offline\u201d). Tell staff one habit: open the pages they need once each morning while connected. On shared devices, sign out at the end of the day. Pupils can be registered one at a time offline under Admin \u2192 Import; the list goes as one batch for a second administrator to approve." },
              { title: "Create your staff", body: "Admin → Users: add teachers, accountants and other staff. Each gets a one-time temporary password and must reset it at first login. Assign or change roles under Admin → Roles." },
              { title: "Import your students", body: "Admin → Bulk import: upload a CSV. A pupil needs only a NAME — a sign-in identifier is generated from it and your school's domain, and two pupils sharing a name both import. Upload AT MOST 200 rows at a time; a bigger file is refused before anything is created, because the sign-in slips are shown once and a request that takes too long would lose them. A DIFFERENT administrator approves the batch, and approval issues one-time passwords each pupil must change at first login. Guardians import the same way under Admin → Parents." },
              { title: "Approve new guardians", body: "Admin → Parents: every guardian — one added by the office or a whole CSV — waits for a principal or school admin who did not send it. Open the batch with Review rows: each row says whether it creates a new account, adds a child to an existing parent (and which children they already have), or will be refused and why. Approve to create the accounts and links; the one-time sign-in slips are shown to you, once. A guardian link opens a child's records, so no one person can make one. The sender may withdraw a batch they sent." },
              { title: "Build classes & subjects", body: "Classes: create classes, assign teachers, set the class supervisor (form teacher), enrol students and link guardians. Set up the academic session and terms so grading has the right periods." },
              { title: "Set up the timetable", body: "Timetable: define periods and rooms, then place lessons — double-bookings are rejected automatically." },
              { title: "Or let it build the timetable for you", body: "Timetable → Auto-generate: set how many lessons a week each subject offering needs, mark when teachers are unavailable, and fix a room to an offering if it must have one. The solver builds a conflict-free grid from those constraints and SHOWS ITS WORKING — how many lessons it placed, and for anything it could not, which constraint blocked it. Review the result and hand-tweak as usual; tick “replace existing lessons” only if you mean to start over." },
              { title: "Configure fees", body: "Fees: build your fee catalog and issue invoices. Parents pay online by card \u2014 and by mobile money where your country has it (M-Pesa, MTN MoMo, Airtel Money). Money settles to the bank account you register; large manual postings and all refunds need a second approver." },
              { title: "Review admissions", body: "Admin → Admissions: public applications arrive quarantined from student data until you review them. If you charge an admission-form fee, paid/unpaid status shows on each application." },
              { title: "Brand your portal", body: "Admin → Branding: upload your school logo (any PNG, JPEG or WebP — it is squared, trimmed and resized for you, with a preview before upload) and pick your brand colour from the colour chart, a hex code or the sliders, with a live light/dark preview and a readability check — it appears for every member and on generated documents." },
              { title: "Cover for absent teachers", body: "Timetable → Teacher cover: pick a date range and the system lists every lesson whose teacher is on approved leave, so nothing is left unattended. Assign a reliever — it refuses anyone already teaching that period and notifies whoever you pick." },
              { title: "Set the school day", body: "Attendance → The school day: when pupils resume, when staff resume, and the grace in minutes (10 unless you change it) — all on your school's own clock, shown on the card, so 07:45 means 07:45 where your school is. A member of staff clocking in after the staff time plus the grace is marked late. A pupil scanned in at the gate after the pupil time plus the grace is marked late, with the time; with no pupil time set, only a teacher marks a pupil late. Changing it needs your password again, applies from the next arrival, and never rewrites a mark already made." },
              { title: "See whose registers are not being taken", body: "Attendance: the month board lists every class against every school day — green where the register was taken, grey where a school day passed with pupils on the roll and no register — with the classes that missed the most first. Click a class to open its month: pupils by days, the same colours as each pupil's calendar. A missed register leaves every pupil in it unrecorded for that day; it is counted beside the attendance figure, not inside it." },
              { title: "Run exams", body: "Exams: schedule a sitting (hall, date, time, seats), seat a whole class in one click, and roster invigilators. Editing a sitting is non-destructive, clashes are detected before you commit, and you can print a hall pack (seating chart + attendance sheet). Students and parents see only their own hall, time and seat, once the schedule is approved; invigilators see their duties at once." },
              { title: "Promote the school at year end", body: "Classes → Promotion: stage a batch for a class and it moves NOTHING until a different senior approves it. Each pupil can be set individually — promoted, RETAINED in the present class, or moved down to a class you name. Every outcome is somebody's decision recorded, never computed from marks, and the approved decision prints on that term's report cards." },
              { title: "Messages that did not arrive", body: "Notifications: if an email bounced, a phone number was rejected, or a message was skipped because the school had run out of credits, it is listed there with the reason. Everyone listed still has the message in their in-app inbox — it is the email or SMS copy that failed. Someone with NO email address on file is not listed message by message: the panel counts them once (“12 parents have no email address on file”) and links to where an administrator can add their addresses; until then their notices reach the app only, and nothing is retried or piles up. Unread messages of people who have left, or have never signed in, are cleared after about 18 months, as read ones are. The panel stays hidden when there is nothing wrong." },
              { title: "Move the school on a term", body: "Classes: when a term ends, roll the school on to the next one. It moves the CURRENT pointer only \u2014 past terms, their registers and their results stay exactly as they were. A daily sweep does it automatically if you forget." },
              { title: "Chase incomplete student profiles", body: "Students: a completion figure shows what is still missing (date of birth, gender, phone, address, town and state), and a daily reminder goes to the pupil and their guardians until it is submitted." },
              { title: "The profile review chain", body: "A pupil, or their parent, fills in their own details under School profile in the menu (parents: one card per child, also linked from My children) and SUBMITS it; the office can do the same on the pupil's record. The class supervisor CHECKS it, then an administrator APPROVES it — the panel shows whose desk it is on (Not submitted / With the class supervisor / With the school office / Changes requested / Approved). While a reviewer has it, it cannot change; a reviewer asking for changes writes a note saying what. The admission number and the office's notes are the school's — a family never edits them. Correcting an approved profile sends it back to be checked again." },
              { title: "Run the desk with ID cards", body: "Scan: point a handheld scanner at a student or staff ID card and it resolves to that member \u2014 for the library desk, the gate, or an exam hall. Checking a student IN also marks them present in today\u2019s register \u2014 unless the class teacher has already marked them, which a scan never changes. It does not take the register: the class teacher still does, and marks anyone who did not scan in. A card from another school returns nothing at all."},
              { title: "Correct an old register", body: "You hold the approval for attendance amendments, so registers older than 7 days you can edit directly \u2014 and you are who a teacher\u2019s correction comes to. Approvals: look for attendance amendments alongside the other chains." },
              { title: "A register nobody took is never filled in for them", body: "If a class teacher forgets, NOTHING marks those pupils absent \u2014 not overnight, not ever. An absence has to be recorded by somebody who looked at the room, because an unrecorded absence and a child who was present would otherwise be indistinguishable, and the school would be telling guardians their child missed a day on the strength of a form nobody filled in. What happens instead: the register stays visibly outstanding on the Attendance board with the teacher\u2019s name beside it, and a reminder goes to that teacher each afternoon in your own timezone until it is taken. After 7 days it can still be taken \u2014 it just needs a second senior to approve it." },
              { title: "Require 2FA for staff", body: "Admin → Roles → Require two-factor authentication for staff: when on, every staff member must set up an authenticator app before they can use the app. Students and parents are unaffected." },
              { title: "Find anything fast", body: "The search box in the header jumps straight to a student, staff member, class or invoice — no need to navigate the module first." },
              { title: "Mind the guardrails", body: "Admin → Audit log records every change and sensitive access, newest first: filter it by date (your school's days), by person, by action, by record type, or click a record to see its whole history, and use Load more to page back; Admin → Security handles just-in-time privilege elevation (approved by a DIFFERENT person); Admin → Recertification reviews who still needs their access; Admin → Privacy handles NDPR data-export and erasure requests." },
              { title: "Check your subscription", body: "Billing: your plan, per-student pricing (monthly / per-term −5% / per-year −15%), payment history and renewal — paying activates instantly." },
              { title: "Delegate with junior admins", body: "Appoint a junior admin for day-to-day work (records, attendance, timetable, fee RECORDING, admissions review) while approvals stay senior-only. Appointing one — or adding roles to one — raises an approval that a DIFFERENT senior (the other admin or the principal) must confirm under Approvals." },
              { title: "Archive every term, and name it for the year it covers", body: "Admin → Long-term archives: take a permanent copy of a term or a session — enrolments, registers, subject results, invoices, approvals and the audit trail as they stood. CHOOSE THE TERM OR SESSION FROM THE LIST rather than only typing a label: the list is what BOUNDS the export, and a typed name bounds nothing. An archive labelled \u201c2025/2026\u201d that was taken with nothing selected contains every year your school has ever had, and reads as if it were one. Take one at the close of each term, and one for the session at the end of the year. Ended terms are archived automatically by a nightly sweep, so a hand-taken archive is for a session, a re-take, or a term you want early." },
              { title: "What a good archive label says", body: "Name it so somebody who was not there can tell what is inside without opening it: the school year, the term, and why it was taken \u2014 \u201c2025/2026 First Term \u2014 end of term\u201d, not \u201cbackup\u201d or today\u2019s date. The list shows the window each archive actually covers beside its label, so a mislabelled one is visible; an archive with no window shown covers EVERYTHING. Archives are permanent. Downloading one asks you to re-enter your password and returns a checksum, so whoever receives it can prove years later that the bytes were not altered." },
            ]}
          />
        )}

        {/* Schools outside Nigeria. Deliberately leadership-only: most of it is
            read-only from the school's side (the operator sets the region), so
            the useful content is "what this changes for you" and "who to ask". */}
        {isLeadership && (
          <Guide
            title="Schools outside Nigeria"
            description="What the platform adapts to your country — and what it deliberately refuses to guess."
            steps={[
              { title: "Your region is set for you", body: "Country, timezone, currency, privacy regime, academic calendar shape and grade weighting belong to your school record. They are set by the platform operator, not from inside the app \u2014 changing a region silently moves every register\u2019s day boundary and switches the privacy rules, so it is not a self-service setting. Ask support to change it." },
              { title: "Dates follow YOUR day", body: "\u201cToday\u201d means today where your school is. A register taken at 8am in Singapore or 7pm in Toronto files against the right local date, and money, dates and numbers display in your locale for everyone in your school." },
              { title: "Your academic year has your shape", body: "Three terms, two semesters, four quarters or trimesters \u2014 whichever your country uses. Grade weighting (exam / mid-term / assignment / note) is yours too; the weights must total 100 or the platform falls back to its default rather than producing a wrong total." },
              { title: "Fees in your own currency", body: "Invoices are raised and settled in your currency, and are only ever settled in the currency they were raised in. Where cards cannot reach your currency, mobile money usually can \u2014 see the finance guide." },
              { title: "Payroll: only where it is certain", body: "Statutory payroll is implemented for Nigeria and the United Kingdom. Anywhere else, a payroll run is REFUSED rather than computed with the wrong tax rules \u2014 a payslip that is wrong about tax reaches both an employee and a revenue authority. If you need your country added, ask support; until then run payroll outside the platform." },
              { title: "GDPR schools: the breach register", body: "Admin → Compliance appears where your region is under GDPR. It runs Article 33\u2019s 72-hour clock from when your school BECAME AWARE, tracks whether the people affected were told (which is a separate duty from telling the regulator), and states plainly what is missing \u2014 an absent DPO, gaps in consent \u2014 as loudly as what is in place." },
            ]}
          />
        )}

        {/* The ROLE, not a permission set. `admission.review && !rbac.manage`
            also caught the HR MANAGER, who was being shown a guide to records,
            attendance, timetable and fee RECORDING — work that is not theirs and,
            for fees, not even permitted to them. A guide named after a role is
            gated on that role. */}
        {is("junior_admin") && (
          <Guide
            title="Junior administrators — day-to-day operations"
            description="The operational tier: you run the desk; approvals stay with your seniors."
            steps={[
              { title: "Records, and where they stop", body: "Students, classes, enrolment, guardians, timetable and documents are yours to keep current, and every change is audit-logged under your name. The academic calendar (sessions and terms), assigning subject teachers, schemes of work and the transport register are not: you can see them, and the school admin or principal changes them. TAKING a register is not: it records who physically looked at the room, so it belongs to the class teacher, with the school administrator as cover. You can read attendance and refresh the rollup." },
              { title: "Record fees, don't approve them", body: "Fees: you can issue invoices and record payments. Large payments wait for a senior with approval rights — that separation protects you as much as the school. Refunds are asked for by the finance office, not from here." },
              { title: "Review admissions", body: "Admin → Admissions: triage public applications and their form-fee status." },
              { title: "Need more for a task?", body: "Request just-in-time elevation under Security — a senior approves a time-boxed grant. Your own role changes also require senior approval, so ask your school admin or principal." },
            ]}
          />
        )}

        {(can("workflow.review.head") || can("workflow.review.hr") || can("workflow.review.principal")) && (
          <Guide
            title="Approvers — your stage in the chain"
            description="For heads, HR managers and principals who approve staff requests."
            steps={[
              { title: "Check Approvals regularly", body: "Approvals → your queue shows requests waiting at YOUR stage (leave, staff requests, purchase orders, fee-schedule runs). The staff chain is head → HR manager → principal, and each stage must be a different person." },
              { title: "Before you approve leave, look at the week", body: "A leave request names the dates and the days already used. Two more things decide it, and both are open to you: Leave → who is out shows anyone ALREADY booked off across those dates, and Timetable → cover lists the lessons the absence would leave with no teacher. Arranging the reliever is the administrators' — ask them once you have decided." },
              { title: "Attendance amendments", body: "A teacher correcting a register more than 7 days old raises a request here. Registers in a term that has ENDED cannot be amended at all \u2014 not by you, not with approval \u2014 so if one is wrong the answer is a note on the record, not an edit." },
              { title: "One person, one stage", body: "You cannot act twice on the same request, and you cannot approve something you initiated — the engine enforces separation of duties." },
              { title: "Read the attached files before you decide", body: "A request can carry up to 5 files — receipts, quotations, a photo, a letter — attached by the person who raised it. Open them from the request in Approvals; each opens in a new tab through a link that lasts 15 minutes, and every opening is recorded. What you approve is exactly what was attached: files can only be added or removed while the request is a draft or after it has been sent back for revision, never while it is with an approver." },
              { title: "Sick notes are private", body: "A LEAVE request's attachment is usually a sick note — health information. It can be opened only by the person who applied, whoever is deciding the CURRENT stage, anyone who already decided a stage of that request, and HR managers. Other reviewers and the board see that a file is attached, but cannot open it." },
              { title: "How long attached files are kept", body: "Six years after a request is approved or rejected, its files are removed automatically, sick notes included. The request shows “Kept until” with the date beforehand, and afterwards the entry stays with the file's name and the word removed — so the record still says what the decision was made on." },
              ...(can("lms.content.approve")
                ? [{ title: "Approving lessons and materials", body: "Approvals also brings you teachers' learning content: a head teacher (or head of administration) decides the first stage and the principal the final one. Open the item to read it, play its video or open its PDF before deciding — you see exactly what pupils will. Approve, send it back for revision with a note to the teacher, or reject. Your queue marks the items waiting at YOUR stage, and the principal's approval is what publishes it." }]
                : []),
              { title: "Approve or reject with a note", body: "Your decision advances the request to the next stage (or ends it). The requester is notified automatically at the end." },
              // The head's remark is refused to anyone who is not a principal or
              // school administrator — a HEAD TEACHER holds only grade.read. This
              // step used to tell every approver it was theirs to write, sending
              // the one role it names most directly at a button that refuses them.
              ...(isLeadership
                ? [{ title: "Sign off report cards", body: "Open a student → Report card & remarks: the head's remark is yours to write (the class teacher writes theirs). Both print over a signature line under the name of whoever wrote them, and any approved promotion decision is stamped beside yours." }]
                : [{ title: "Report-card remarks are not yours", body: "The head's remark is written by the principal or a school administrator, and the class teacher writes the other — if you teach or supervise a class you write that one on your own pupils. Your sign-off on results is the grade-publishing approval, not a remark." }]),
              ...(can("workflow.review.principal")
                ? [{ title: "Principal: scholarship requests too", body: "Scholarships → “Awaiting your decision”: you are the FINAL school stage for a student's scholarship request (after the class supervisor and the guardian). Your approval forwards it to the platform sponsor." }]
                : []),
            ]}
          />
        )}

        {/* The cashier: records money taken at the desk, and nothing else. */}
        {can("fee.payment.record") && !can("fee.manage") && (
          <Guide
            title="Cashier — taking payments"
            description="Recording the money families bring to the desk."
            steps={[
              { title: "Record what you take", body: "Fees: find the pupil's invoice (or search their name at the top), open it and use Record a payment — the amount, the method (cash, POS, transfer) and the receipt or teller reference. Record exactly what was handed over." },
              { title: "Every payment waits for a second person", body: "Nothing you record reduces a balance on its own. Each payment waits until the bursar or a finance approver confirms it — and that can never be you. Until then it shows as awaiting approval, so tell the family the payment is received and being confirmed, not that the invoice is settled." },
              { title: "Refunds are not yours", body: "A refund is recorded by the finance office. If a family asks for money back, send them to the bursar or accountant." },
            ]}
          />
        )}

        {/* The auditor: reads everything financial; changes nothing. */}
        {can("fee.read") && can("security.audit.read") && !can("fee.manage") && !can("fee.payment.record") && (
          <Guide
            title="Auditor — reviewing the books"
            description="Reading every financial record without being able to change one."
            steps={[
              { title: "Read-only, by design", body: "You can open every invoice, payment, receipt and finance report in the school, and the audit log — and change none of them. There is no request for extra access either: an auditor who could be lent the power to edit would be auditing their own work." },
              { title: "Where to look", body: "Fees for every invoice and its payment history; Fees → Finance reports for receivables ageing and collection; Reports → Audit log for who did what, and when — filter it to a date range, one person, or one invoice's whole history. A cancelled invoice states when and why it was cancelled." },
            ]}
          />
        )}

        {(can("fee.approve") || (can("fee.manage") && !can("rbac.manage"))) && (
          <Guide
            title="Finance — fees, approvals & settlement"
            description="Collecting, controlling and reconciling school money."
            steps={[
              { title: "Issue and track invoices", body: "Fees: build fee items, raise invoices, and follow DRAFT → ISSUED → PARTIALLY PAID → PAID. Parents can pay any invoice online by card (USD invoices route through the international card gateway automatically)." },
              { title: "A term's fees from one schedule", body: "Fees → Fee schedules: write down once what the term costs — each item under a category, required or optional, and who pays it (a class, a level, a stream, boarders, a bus route, new pupils, a named pupil). The preview shows exactly who would be billed and how much. Submit it and a DIFFERENT fee approver approves it under Approvals; then Publish raises one invoice per pupil, numbered in the school's own sequence. Pupils who join later are billed by running it again — nobody is ever billed twice. To change a published schedule, make a new version: it bills only pupils the old one did not." },
              { title: "A pupil's discount, agreed once", body: "Fees → Discounts: request a sibling, scholarship, staff-child or general discount, or a waiver, for a pupil for a session or one term — an amount off each bill or a percentage, on every item or one category (say, boarding only). A sibling discount needs a guardian the pupil shares with another pupil on roll; a staff-child one a guardian on the staff. A DIFFERENT fee approver approves it under Approvals, and from then on every bill a fee schedule raises for that pupil in the period shows it as its own line. Bills already raised are not changed. End a discount when it should stop." },
              { title: "Correcting one bill: credit notes", body: "On an issued invoice, request a discount or waiver against that bill. Once a different approver approves it, it becomes a numbered credit note (CN-2026-000001…) in the school's own sequence, and staff and the family can download it as a PDF from the invoice." },
              { title: "\u201cI paid but it shows unpaid\u201d", body: "Open the invoice: Online payment attempts lists every card checkout opened on it \u2014 who started it, the amount, and whether the money arrived, is still awaited, was abandoned, or could not start. A checkout is recorded before the card page opens, and pressing Pay twice hands back the same checkout rather than opening a second one, so a family cannot be charged twice by a double click. If money was taken, it is recorded the moment it arrives, even late." },
              { title: "Cancelling an invoice", body: "Cancel asks why, and the reason is shown on the invoice afterwards. An invoice with nothing paid on it is cancelled at once. One that money has been paid against is cancelled INTO THE PUPIL'S CREDIT: the request says how much will move, a different approver approves it under Approvals, and only then is the bill withdrawn and the money put on the pupil's credit balance — ready for another bill, or to be refunded. If the money on it changed meanwhile, the approval is refused and nothing changes. A payment still awaiting approval must be decided first. The family is told either way." },
              { title: "Receipts anyone can check", body: "Every payment received gets ONE receipt when it posts, numbered from the school's own sequence (RCT-2026-000001) — the same number on the PDF, the payment page and the journal export. A payment waiting for approval has no receipt until a second person approves it, and a refund is not a receipt. Each receipt carries a code and a QR: whoever holds it (a sponsor, an employer) can scan it and see the school's own record of that one receipt — number, amount, date, pupil, invoice — so an altered copy shows up by comparison. Receipts issued before this kept their old numbers." },
              { title: "A pupil's account statement", body: "On any invoice, Account statement shows everything billed and paid for that pupil over a period you choose: the opening balance, each bill when it was issued, any later late fee or credit note, each payment with its receipt number, money moved between bills or into credit, cancellations — with the balance after each, and the closing balance owed. Each currency is its own account. A payment still waiting for approval is listed beside the balance, not in it, and credit held is shown separately. A Purpose column, after Entry, says what each entry was for — the bill's term and what it charged (tuition, books…), and for a payment, the bills it paid. Download it as a PDF on the school's letterhead (logo, name and address) with a QR code: anyone holding the PDF — a sponsor, an embassy, a bank — can scan it to see the school's own record of the figures it printed, so an altered copy is caught. Downloading the same statement again keeps the same code. Families see their own children's; the finance office sees anyone's." },
              { title: "Settlements: what the providers actually paid", body: "Fees → Settlements. Each payment provider pays the school's bank in batches — a settlement — less its fees. Download the template from the page, put the provider's settlement report into it (one row per charge: settlement id, the day it was paid, currency, the charge's reference, amount and fee, in ordinary money such as 15000.00), and import it. The file is checked first: if any line is wrong nothing is imported, and each bad line is named. Importing the same file again does nothing; a settlement you already hold is skipped. Every charge is then matched with what was recorded: matched; a different amount from what was charged (the difference is shown); recorded but still awaiting approval; another currency; a credit purchase or form fee; settled twice; or not one of ours. When the books catch up — a payment approved, a missing one recovered — open the settlement and choose Match again. Importing moves no money. Once the platform pulls Paystack's settlements for your school, they arrive here by themselves each morning, and the page also lists card payments from the last 90 days that no settlement has covered after 5 days — money that should have reached the bank and has not. A settlement that would mix your charges with another school's is never shown to either school; the platform reviews it." },
              { title: "Finance reports", body: "Fees → Reports lists eight: the invoice register, outstanding by class, payment methods, discounts & waivers, credit balances, refunds, reconciliation exceptions and fee-category performance. Choose a period (the end day is included) — or, for balances, see them as at now. Each shows a total per currency over every row, never added across currencies, and downloads as a spreadsheet with exactly the same rows. The auditor and the board can read them too." },
              { title: "Reconciliation cases: every difference, owned until it is settled", body: "Fees → Reconciliation. Each settled charge the books do not explain becomes a numbered case (RC-…) the moment its settlement arrives — with what you expected, what the provider paid and the money at issue, which never change. The top of the page counts every open case by age and owner, with the money per currency; the list below is oldest first and can be narrowed to yours, to nobody's, or to one kind. Give each case an owner (they are told), and close it by saying what it was: explained, your records corrected, or the provider corrected it. A case about money the school has not received (a card payment never settled, or settled short) is sent to a different fee approver to close, with how it ended. Match again on a settlement closes the cases the books now explain by themselves. A card payment the provider has not settled can be opened as a case from the Settlements page. When a settlement FILE you import covers such payments, their cases do not close on the importer's word: a different fee approver confirms the file under Approvals first (a settlement the provider reports itself closes them directly). Money that will not be recovered is written off only by a different fee approver, under Approvals. Nothing here moves money: correct the books on the payment itself." },
              { title: "The cash desk", body: "Fees → Cash desk. Type two letters of a pupil's name to open their payment page and take the money. At the end of the day the same page counts the till: what you keyed today (the school's day, by when you entered it), per currency, method and status — posted, waiting for a second signature, rejected — with refunds kept apart and naira never added to dollars. Online payments are not the desk's and are not in it. A cashier sees their own till; the finance office can open anyone's from the Till list." },
              { title: "Proof of payment", body: "On a payment's page, Attach a slip or screenshot adds the teller slip or transfer screenshot behind it — a cashier on the payments they keyed, the finance office on any. It must be a PDF, JPEG or PNG; the file itself is checked, not its name. The approval queue says how many proof files each payment has, and the approver opens them before signing. Nothing attached is ever deleted; a wrong file is answered by attaching the right one." },
              { title: "The same slip twice", body: "Type the transfer or teller-slip reference when you record a payment. If another payment already carries it (any pupil, any capitals or spaces), the payment is not recorded and the earlier one is named — it is almost always the same money keyed twice. If it really is a different payment, choose It is a different payment — record it; that is recorded, and the approver sees the other payment beside it in the queue. A refund's payout reference is not checked against payments (money going out is not money received), and a rejected payment's reference is free again, so a corrected payment can carry the same slip." },
              { title: "Refunds", body: "A refund is asked for on the payment it returns: open the payment (from its invoice) and use Refunds. Say how much, off which invoice, why, and how it goes back — to the card that paid (through the card provider) or paid out by the school. You can refund at most what that payment still has on the bill, less any charge marked non-refundable, less refunds already asked for: an open refund HOLDS its amount, so two people cannot refund the same money. A different fee approver decides it under Approvals. Then, under Fees → Refunds → To send, record the payout (method and the transfer or voucher reference) or Send to card. Only then does the balance move, the family is told, and a payment refunded in full has its receipt voided. A card refund waits With the card provider until the provider confirms it — checked every hour, or now with Check. Never pay one of those by hand: it may still arrive on the card." },
              { title: "Voiding a receipt", body: "On the payment's page, Void this receipt asks a DIFFERENT fee approver to decide under Approvals — nothing changes until then. With a replacement (the usual case: a lost or misprinted copy) the payment gets a new receipt with a new number and code; without one (the money was handed back) it is left with none, and it stays without one. The old receipt is never deleted or renumbered: anyone checking it is told it is VOID, and the family is told which receipt to keep. The payment itself is never changed by a void." },
              { title: "One payment for several bills", body: "When a family pays for the whole term in one transfer, open any of the pupil's invoices and choose Record one payment across this pupil's invoices. It is applied oldest due first, or to the invoices you tick in the order you tick them, and the page shows the split before you record it. If the amount is more than they owe, you must tick to keep the rest as the pupil's credit — otherwise it is refused, so a mistyped amount is caught. The family gets one receipt naming each bill." },
              { title: "Money on the wrong bill", body: "Open the payment (Details on the invoice's payment list) to see where its money is on each invoice and every change, oldest first. To move part of it to another of the same pupil's open invoices, ask from that page; a different approver decides under Approvals, it is checked again then, and the family is told. Nothing is ever edited — a move cancels the old row with a minus row and writes a new one, so the history stays readable." },
              { title: "Mobile money, where your country has it", body: "On the invoice page a parent can pay from their phone \u2014 M-Pesa in Kenya and Tanzania, MTN MoMo in Ghana, Uganda, Cameroon, C\u00f4te d\u2019Ivoire, Rwanda and Zambia, Airtel Money in Kenya, Uganda and Tanzania. The rails offered follow YOUR school\u2019s country; nothing is shown where it would not work. The prompt goes to their handset, so the screen waits for them to approve it rather than claiming success." },
              { title: "Why a payment can be refused outright", body: "An invoice is only ever settled in the currency it was raised in. If a gateway cannot handle that currency it refuses the charge and says so, instead of quietly billing in its own \u2014 which would take the right number of the wrong money and mark the invoice paid. If card is refused, mobile money usually covers the same country." },
              { title: "Understand maker-checker", body: "Payments of ₦50,000+ post as pending until a DIFFERENT staff member with approval rights confirms them, and every refund is a request a different approver decides — you cannot approve your own entry. Discounts and waivers work the same way: request one on the invoice page and a different approver confirms it before the total changes. This protects you as much as the school." },
              { title: "Receipts send themselves", body: "Every posted payment — cash you record or a card payment online, partial or full — automatically receipts the payer, the guardians and the student, with the new balance. A numbered receipt PDF can be downloaded from any posted payment row. Overpayments are flagged to you as refund-due — or move the excess to the student's credit balance in one click. A refund is asked for on the payment (Refunds), and once approved goes back to the card through the card provider or is recorded when the school pays it out." },
              { title: "Collect by bank transfer", body: "On any invoice, create the student's dedicated account number once — transfers to it credit their oldest unpaid invoice automatically, no hand-recording. A transfer with no open invoice lands on the student's credit balance and you're told." },
              { title: "Payment plans & credit", body: "Split any issued invoice into scheduled parts (the parts must add up to the total; each shows PAID / DUE / OVERDUE as money arrives). A pupil's credit — prepayments, overpayments moved to credit, and paid bills cancelled into credit — is applied AUTOMATICALLY: to their open bills (oldest due first) when it arrives, and to each new bill as it is issued (single, bulk or a fee run). The Apply credit button on an invoice remains for anything left over. When you record one payment across several bills and choose to keep the excess as credit, it is kept — and used on the next bill issued. A library fine already paid on its bill (online or from credit) is refused at the desk, so it is never taken twice." },
              { title: "Late fees run themselves", body: "Fees → Reports → Automatic late fee: set a flat fee and grace period once; invoices still unpaid past due + grace get the fee added exactly once, guardians notified. Overdue payment reminders also go out weekly on their own — the manual reminder button remains for ad-hoc pushes." },
              { title: "Set up direct settlement", body: "Fees → Reports → Fee settlement account: register the school's bank once and every online payment splits straight to it — the platform never holds your fees. A new account takes effect only when a DIFFERENT principal or school admin approves it under Approvals, and every fee approver is told, because one person able to redirect the fees is a way to take them. You also choose who bears the card-processing charge (parent or school), and can set an admission-form fee for public applicants." },
              { title: "If a payment is disputed", body: "Fees → Reports → Disputes: chargebacks raised at the card gateway appear with their evidence deadline the moment they open. Record your response in-system and submit evidence on the gateway dashboard — an unanswered dispute is lost by default. When a dispute on a fee payment is LOST, the books follow the money by themselves: the amount the bank took back comes off the bill (the bill is owed again and the family is told), the receipt is voided if all of it went, and any refund of that payment not yet sent is cancelled — the bank has already returned the money. If part could not come off a bill (it was already refunded, or is in the pupil's credit), the dispute says so for you to review. A charged-back payment can never be refunded again." },
              { title: "Read the reports, export the journal", body: "Fees → Reports: receivables aging and collection summaries. Journal export downloads every posted payment (signed amounts, receipt numbers) as CSV for your accounting software. Scholarship awards arrive as credits on the student's invoice, clearly marked." },
            ]}
          />
        )}

        {/* The report card is assembled from four separate acts by three
            different people — marks, behaviour, remarks, promotion — and nobody
            could see the whole shape of it anywhere. */}
        {can("grade.write") && (
          <Guide
            title="Report cards — what goes on one, and who puts it there"
            description="Four separate acts by three different people, assembled into one document."
            steps={[
              { title: "The marks", body: "Grades: each subject carries four components — exam, mid-term test, assignment and class note. The card prints them as C.A. (the three continuous-assessment parts added together) and Exam, with the total, the grade letter and the pupil's position in that subject. What each column is out of is printed in the table itself." },
              { title: "How the class did", body: "Beside each pupil's mark the card shows the class average and the lowest/highest scored. A parent reading \u201c65\u201d learns something quite different when the class average is 49 than when it is 82." },
              { title: "Skills and behaviour", body: "Twenty traits in four groups — personal development, sense of responsibility, social development and psychomotor skills — each rated 1 to 5. Open a pupil's record to enter them; Grades shows a per-class list of who still needs rating, as \u201c17 of 20\u201d rather than a tick, so nothing is quietly half-done. These are never averaged into any mark: a behaviour rating and a mathematics score are different kinds of statement about a child." },
              { title: "Who may rate them", body: "The pupil's class teacher or supervisor, or a school administrator. Every rating records who gave it and when, and can be corrected — a mis-click on a child's honesty must be fixable." },
              { title: "The scale is printed, not assumed", body: "The card states what 1 to 5 mean in words, and the grade key states every band with its range and its word (\u201cA1 75\u2013100 excellent\u201d). A letter a family cannot read has not really reported anything." },
              { title: "The two remarks", body: "Open a pupil \u2192 Report card & remarks. The class teacher writes theirs; the principal or a school administrator writes the head's. Both print over a signature line UNDER THE NAME of whoever wrote them — a comment about a child is somebody's judgement, not the building's." },
              { title: "The year, not just the term", body: "Beneath the term's marks the card shows each subject across every term of the session: each term's total, the annual average, its grade and word, and the pupil's place in that subject for the year — plus the cumulative score. A third-term card that showed only third-term marks would say nothing about the year." },
              { title: "The promotion line", body: "If a promotion has been decided and approved for that term, it is stamped beside the principal's comment — PROMOTED TO …, TO REPEAT THE CLASS, or GRADUATED. It is never derived from the averages above it: the system does not award a year, a person does, and if nobody has decided the line simply does not appear." },
              { title: "Generate and share", body: "Generating a card also files a copy in the pupil's Documents, so the family can retrieve it themselves rather than relying on the copy you downloaded. Guardians are notified only once the file really exists." },
              { title: "Attendance on the card", body: "Term-scoped, and it leads with how many times the school actually opened — \u201cpresent: 46\u201d means nothing without the denominator. Term start, term end and next term's start print alongside." },
            ]}
          />
        )}

        {can("hr.read") && (
          <Guide
            title="HR — staff records, leave & payroll"
            description="The staff lifecycle from recruitment to exit."
            steps={[
              { title: "Clock-in without a connection", body: "Open the kiosk display while connected: it keeps the next eight hours of codes, so it carries on showing the right code if the connection drops. Staff can clock in and out offline too; the clock-in is checked against the code that was on the display at that moment, so it is still proof of presence, and it replaces the evening \u201cno clock-in\u201d mark if it syncs after 19:00. Clock-ins more than seven days old can no longer sync \u2014 record those by hand. See \u201cWorking offline\u201d." },
              { title: "Keep the register complete", body: "HR: every staff account should have an employment record — the page flags accounts still missing one. Salaries are encrypted; every view of them is logged." },
              { title: "Recruit through the pipeline", body: "HR → Recruitment: open requisitions, track applicants (the public careers page feeds them in, CVs attached), and convert a hire into a staff account + employment record in one step. A hired candidate's CV moves into their employment record; a candidate who is not hired has their CV removed 6 months after being turned down (rejected, or the vacancy closed) — the screen shows the date." },
              { title: "Leave flows through approvals", body: "Staff apply on the Leave page; requests route head → HR manager → principal. Balances (including half-days) update automatically on final approval, and the leave calendar shows who's out. A sick note attached to a leave request is filed in the staff member's documents and can be opened only by them, whoever is deciding the current stage, anyone who already decided a stage, and HR managers. It is removed six years after the request is decided." },
              { title: "Applicants' CVs are not kept for ever", body: "HR → Recruitment shows each CV with “kept until” and its date once the candidate has been turned down — rejected, or the vacancy closed or was filled without them, whichever came first. Six months after that the CV is removed automatically and the entry says “CV removed” with the date; the candidate's name, email and stage stay, so your recruitment record still reads. Moving a candidate back into the pipeline, or reopening the vacancy, stops the clock. A hired candidate's CV is never removed — converting them files it into their employment record." },
              { title: "The staff day closes itself", body: "HR \u2192 Staff attendance: each evening, anyone with no clock-in is marked absent and anyone on approved leave is marked on leave \u2014 so the month\u2019s figures count everybody, not only the people somebody remembered to mark. \u201cClose today now\u201d does it early. A day someone clocked into and never out of is listed separately: that is the one to ask about, not an absence." },
              { title: "One person's month", body: "HR → a member of staff: their month day by day — green present, yellow late, red absent, blue on leave, grey for a day nothing was recorded (the evening close did not run) — with clock-in and clock-out times, above the compiled monthly history. Days before their start date are not counted against them." },
              { title: "Correcting a staff mark", body: "You can correct anyone\u2019s mark for the last 7 days directly. Older than that it becomes an approval another senior (principal, school admin or HR manager \u2014 never you) must confirm, because a correction to an old record is a claim about the past. Nobody can mark their own attendance at all, whatever their role." },
              { title: "The gate display", body: "Running a screen at the door? Open /kiosk on it. It shows the rotating code full-screen and nothing else \u2014 no register, no names \u2014 so it is safe to leave unattended in a corridor. Five wrong codes in ten minutes pause that person\u2019s clock-in for the rest of the ten minutes, and every wrong code is recorded \u2014 if somebody is locked out, record their attendance for them here." },
              { title: "Biometric terminals", body: "HR \u2192 Staff attendance \u2192 Devices: register a terminal, then map each badge code to a member of staff. You cannot map your own badge \u2014 a colleague does it, so nobody\u2019s attendance is in their own hands. A terminal\u2019s scans are accepted up to 72 hours late (one offline over a weekend still delivers Friday on Monday); a scan dated in the future, or older than that, is refused and counted on the device\u2019s record rather than filed." },
              { title: "Salary changes are maker-checker", body: "One person requests, a different person approves — both with password re-confirmation. The request history IS the salary history. Allowances and deductions — added OR removed — and staff loans follow the same discipline: nothing reaches payroll until a second person approves, and nobody requests or decides a change to their own pay, promotion or exit. An employee record's quick edit never changes title, grade, contract end or exit; those are their own two-person requests." },
              { title: "Run payroll", body: "HR → Payroll: a run snapshots active salaries with your COUNTRY's statutory deductions and loan recoveries computed; a second person finalises. Payslips, bank-export and remittance CSVs come from the run, and which statutory schedules you can file follows your country too — a run is refused outright for a country whose rules are not implemented, rather than computed with another country's. 13th-month/bonus runs are supported." },
              { title: "Exits are settled, not deleted", body: "Offboarding computes the final settlement (pro-rata pay + unused leave − outstanding loans) under maker-checker, auto-opens the offboarding checklist, and the record is retained as statutory history." },
            ]}
          />
        )}

        {/* The alumni register had NO guide at all, in either document — a
            shipped module, a permission three roles hold, and a broadcast that
            emails former pupils, explained nowhere. The thing that most needs
            saying is who a broadcast actually reaches. */}
        {can("alumni.manage") && mod("alumni") && (
          <Guide
            title="Alumni — the register and the broadcast"
            description="Former pupils stay reachable after their account is closed."
            steps={[
              { title: "Record them as they leave", body: "Alumni: add a former pupil with the year they left, a contact email and what they went on to do. A pupil who is exited properly keeps their records, but their SIGN-IN is closed — which is exactly why this register holds a contact address of its own." },
              { title: "The email address IS the audience", body: "A broadcast is sent to the addresses on these records, directly — not into the app. An alumnus cannot sign in, so a message put in an inbox would reach nobody. A record with no email address is not written to." },
              { title: "Check the two counts before you rely on it", body: "Sending reports how many were queued AND how many were unreachable for want of an address. \u201cSent to 40\u201d out of a register of 200 is the honest answer, not a failure — add the missing addresses on this page and send again." },
              { title: "Filter by year", body: "Send to one leaving cohort rather than the whole register — a reunion for the class of 2015 need not reach everybody." },
            ]}
          />
        )}

        {/* Three guides, not one. A librarian was being shown hostel roll-call
            and fleet scheduling because all three shared a gate — and none of
            these roles can act on the other two: a warden holds hostel.manage
            only, a driver transport.read only, a librarian library.manage only.
            A guide that describes work you cannot do teaches people to skim. */}
        {can("hostel.manage") && (
          <Guide
            title="Hostel — wardens"
            description="Your house: who sleeps where, who is signed out, and what needs fixing."
            steps={[
              { title: "Know your house", body: "Hostel: rooms, bed availability and current allocations. A warden sees their OWN hostel; a head warden sees every hostel in the school." },
              { title: "Allocate and transfer", body: "Give a boarder a bed, or move them between rooms. A room at capacity is refused rather than overfilled — two wardens allocating the last bed at the same moment cannot both succeed." },
              { title: "Take the roll-call", body: "Record who is present in the house. It is a hostel record and separate from the classroom register." },
              { title: "Exeat passes need a second warden", body: "You raise an exeat; a DIFFERENT warden approves it, and the guardian is notified when it is granted. An exeat still out past its return time is flagged to you by a daily sweep." },
              { title: "Log maintenance and incidents", body: "Faults and incidents are recorded against the room, so a recurring problem is visible rather than remembered." },
              { title: "Hostel fees go through approval", body: "A hostel fee run does not bill on your say-so: it raises a fee-schedule request that someone with fee approval confirms first." },
            ]}
          />
        )}

        {can("transport.read") && (
          <Guide
            title="Transport — drivers and the fleet"
            description={can("transport.manage") ? "Your fleet: vehicles, routes, trips and costs." : "Your vehicle, your route and the children aboard."}
            steps={[
              { title: "Your vehicle and route", body: "Transport: the vehicle assigned to you, its route and today's passenger list." },
              { title: "Confirm every child aboard", body: "Mark each child on at pickup and off at drop-off. Their guardian is alerted automatically — this is the record that answers \u201cdid my child get on the bus\u201d." },
              { title: "Share the bus location", body: "Start sharing when you set off so families can see where the bus is. It stops when the trip ends." },
              ...(can("transport.manage")
                ? [
                    { title: "Run the fleet", body: "Vehicles, drivers, routes and stops are yours to manage, along with AM/PM trip scheduling." },
                    { title: "Changing a route alerts families", body: "Editing a route notifies the parents of every child on it automatically — you do not have to tell them separately." },
                    { title: "Log fuel and maintenance", body: "Costs recorded against a vehicle build the running-cost picture in analytics." },
                    { title: "Transport fees go through approval", body: "A transport fee run raises a fee-schedule request that someone with fee approval confirms before anything bills." },
                  ]
                : []),
            ]}
          />
        )}

        {can("library.manage") && (
          <Guide
            title="Library — librarians"
            description="The catalogue, loans and fines."
            steps={[
              { title: "Keep the catalogue", body: "Library: add titles and copies. A book with loan history cannot be deleted — the borrowing record outlives the stock decision." },
              { title: "Issue and return", body: "A copy must actually be available to issue, and the claim is atomic: two desks issuing the last copy at the same moment cannot both succeed. Returning restores availability." },
              { title: "Fines", body: "Overdue loans accrue the fine your school configures; settle them from the loan." },
              { title: "Use the scanner", body: "Scan: point a handheld reader at a student or staff ID card to pull up the member at the desk instead of typing a name." },
            ]}
          />
        )}

        {can("workflow.veto") && (
          <Guide
            title="Board — oversight"
            description="Read-only visibility with one deliberate power."
            steps={[
              { title: "See without touching", body: "You can read classes, grades, workflows, fees, scholarships and documents across the school — but not modify them." },
              { title: "The veto", body: "You may veto a request while it is still under review, or after it has been approved — the one active power the board holds, and it is audit-logged like everything else. Vetoing a request that is still under review STOPS it: it never takes effect and there is nothing to unwind." },
              // Says what it DOES NOT do. A veto lands after the approval has
              // already taken effect — the role was granted, the charges are on
              // families' invoices, the marks are published — and it records the
              // board's decision rather than reversing it. Proven live: a vetoed
              // junior-admin appointment left the role on the account. A board
              // member who believes the button undoes the act will not go and
              // ask anyone to undo it.
              { title: "After approval, a veto records — it does not reverse", body: "If you veto a request that was ALREADY APPROVED, whatever the approval did has already happened: the role was granted, the charge is on the family's invoice, the marks were published. Vetoing does not undo it — ask the relevant office to reverse it, and everyone who approved it is told at the same time. Veto it while it is still under review and this does not arise." },
            ]}
          />
        )}

        {can("game.leaderboard.read") && (
          <Guide
            title="Games — learning through play"
            description="Curriculum-themed games for engagement and friendly competition. They only ever produce points and practice — never a grade or a penalty."
            steps={[
              { title: "Find the games", body: "Games in the left menu lists every game. Each has its own screen with a live leaderboard that updates as you play." },
              { title: "Number-guessing (Dead & Wounded)", body: "Quick Duel is a head-to-head code-breaking match; the Elimination Ring knocks players out one by one (crack your target's code to eliminate them and inherit their progress); a Class Race has everyone racing to crack one shared code — first three home win. Teachers open races; principals and admins can run whole Leagues and Knockouts." },
              {
                title: "Live Quiz, Hangman & Typing Race",
                body: can("game.quiz.host")
                  ? "Host a themed multiple-choice quiz, a Hangman round or a Typing Race for your class — difficulty sets the challenge, and students score for speed and accuracy. Starter quizzes are ready to host; you can author, edit and delete your own."
                  : "Join the quiz, Hangman round or Typing Race your teacher opens — answer before the timer, guess the word before the lives run out, or type the passage fastest and most accurately.",
              },
              { title: "Checkers & Chess", body: "Challenge a classmate directly: create a game and share it (or join an open one), then take turns. Each game carries a chess clock — pick the time control (Classical, Rapid or Blitz) when you start. If your opponent's clock runs out, you can claim the win." },
              { title: "Ultimate — cross-school", body: "The one arena that crosses schools. Entering needs your school enrolled AND (for students) explicit guardian consent; you compete under a pseudonymous handle — your real name never leaves your school. Scholarship exams held “in the games arena” run here too." },
              { title: "Fair play by design", body: "Every move, guess and answer is validated by the server, so the games are cheat-resistant — and nothing a game does ever affects a mark, a grade or a record." },
            ]}
          />
        )}

        {/* Module task guides — each gated on the permission that does the work
            (and the plan module, where there is one), so a reader sees only the
            tasks they can actually carry out. The same flows, mapped to their
            routes, are in /reference; the manual's "Module by module" chapter
            is the leader's version. Keep the three in step. */}
        {can("timetable.write") && mod("timetable") && (
          <Guide
            title="Timetable — building the week"
            description="From periods and rooms to a generated grid."
            steps={[
              { title: "Periods and rooms", body: "Timetable: create the periods of the day (or generate a day of them at a fixed length) and the rooms. A class can have a base room, and a subject can be tied to the room it must use." },
              { title: "Lessons a week", body: "Each subject a class takes needs a teacher and a number of lessons a week (Classes → a class → subjects). Those quotas are what the generator fills; a subject with no teacher is listed as unstaffed." },
              { title: "Availability", body: "Mark the periods each teacher cannot teach. The generator never places a lesson there." },
              { title: "Generate or place by hand", body: "Generate fills the week and keeps every lesson already placed, then lists what it placed, what was already there, and what it could not place with the reason. A hand-placed lesson that clashes (same teacher, room or class in one period) is refused. A large school can take a minute or two — let it finish rather than pressing again." },
            ]}
          />
        )}

        {can("exam.manage") && (
          <Guide
            title="Exams — running an examination season"
            description="Halls, seats, invigilators and the approval that publishes CBT papers."
            steps={[
              { title: "Schedule and sittings", body: "Exams: create the term's schedule and add each sitting — subject, class, hall, date and time. Clashes are shown before you commit." },
              { title: "Seats and invigilators", body: "Seat a class 1 to N in one action, or the whole schedule. A hall's capacity is enforced. Invigilators must be staff, and each is told of the duty." },
              { title: "Approval", body: "Submit the schedule: the head teacher, then the principal, approve — neither may be you. Approval publishes the schedule's CBT papers, seats each CBT sitting from its class list, and is the moment pupils and parents first see their halls and seats — they are told then. A sitting with no schedule skips approval and is visible as soon as it is seated." },
              { title: "On the day", body: "Print the hall pack (seating plan and attendance sheet) and record who sat. A CBT sitting is released on its own date by the principal, a head teacher or a school administrator." },
            ]}
          />
        )}

        {can("cbt.manage") && mod("cbt") && (
          <Guide
            title="CBT exams — from question bank to gradebook"
            description="For teachers setting computer-based tests."
            steps={[
              { title: "Pupils who lose the connection mid-exam", body: "Nothing to do. A pupil who has started keeps working, their answers are kept on their device, and they are sent when the connection returns. Only answers given before time ended count, within eight hours of the exam ending. On Results, a paper whose answers arrived after time ended shows \u201csent late (offline)\u201d \u2014 information for you to review, because a device\u2019s clock can be wrong, never a penalty. A paper closed by the clock is re-marked when its in-time answers arrive. Pupils must START the paper while connected." },
              { title: "Question bank", body: "CBT exams: create a bank under a subject you teach and add objective questions (one correct option) and theory questions (marked by hand). The subject decides who may edit it and where the marks are recorded." },
              { title: "Exam and approval", body: "Create a timed exam from the bank and request publication. A reviewer who is not you approves it before pupils can see it." },
              { title: "The sitting", body: "The clock is the server's. A sitting still open when time runs out is closed and scored as it stands. Leaving the exam window is recorded as a signal for you, never a penalty." },
              { title: "Marking and answers", body: "Mark theory answers without seeing whose script it is. Objective scores are figures for you to check. Correct answers stay hidden until you ask and the principal approves their release." },
              { title: "Record grades — before the term is published", body: "Record grades writes the scores into the gradebook's exam column, scaled to your school's weighting. After the term is published it sends that subject back to draft until it is approved again." },
            ]}
          />
        )}

        {can("admission.review") && mod("admissions") && (
          <Guide
            title="Admissions — from application to pupil"
            description="Two people decide; the documents follow the child."
            steps={[
              { title: "Form fee and required documents", body: "Admin → Admissions: set the form fee (unset means free) and the documents an applicant must send." },
              { title: "Review", body: "Applications arrive from your public enrol page, held apart from pupil records. A school administrator reviews first and the principal decides finally — two different people. You can schedule an entrance exam from the application." },
              { title: "Documents", body: "Accept or reject each document the family uploaded, with a reason, or waive one that does not apply." },
              { title: "Convert", body: "Conversion creates the pupil's account, enrols them (capacity is checked) and moves their documents onto their record. A declined applicant's documents are deleted 90 days after the decision." },
            ]}
          />
        )}

        {(can("certificate.issue") || can("member.scan")) && (
          <Guide
            title="Certificates, ID cards and the scan desk"
            description="Issue, reprint, verify — and scan cards at the gate."
            steps={[
              { title: "The scan desk without a connection", body: "Open Scan ID once each morning while connected: the desk keeps a list of the school\u2019s members for the day, so it can still say who each card belongs to. A check-in scanned offline is kept on the device with its time and marks the register when it syncs \u2014 an on-time arrival stays on time. A code not on the list is checked when it syncs. See \u201cWorking offline\u201d." },
              ...(can("certificate.issue") && mod("certificate")
                ? [
                    { title: "Issue", body: "Certificates: issue a certificate or ID card to one person or a whole class. Each certificate has a unique serial." },
                    { title: "Reprint", body: "A reprint reproduces the original — same serial, words and issue date. If a person holds several of one kind, choose which from their history." },
                    { title: "Verify", body: "Certificates → Check a certificate: enter a serial. Another school's serial is reported as not found, in the same words as one that does not exist." },
                  ]
                : []),
              ...(can("member.scan")
                ? [
                    { title: "Scan a card", body: "Scan ID: scan the QR to see the holder's name, role, class and status — never medical or contact details — and record a check-in, check-out, library or exam scan. Every scan is recorded." },
                    { title: "Gate check-in fills the register", body: "Checking a pupil in marks them present in today's register, or late (with the time) after the resumption time plus the grace. It never overwrites a mark a teacher has already made." },
                  ]
                : []),
            ]}
          />
        )}

        {(can("discipline.file") || can("discipline.manage")) && mod("discipline") && (
          <Guide
            title="Discipline"
            description="A complaint, reviewed by people — never decided by the system."
            steps={[
              { title: "File", body: "Discipline: name the person from the list — pupils can name classmates and their own teachers. You cannot file against yourself. Reviewers are told a case is waiting; the person it is about is not." },
              ...(can("discipline.manage")
                ? [
                    { title: "Investigate", body: "Assign investigators, record findings and attach evidence (PDF, JPEG or PNG, up to 10 MB). The person a case is about cannot read, add to or close it." },
                    { title: "Resolve", body: "Uphold or dismiss with an outcome. The person — and for a pupil, their guardians — are told it has concluded and to contact the office; the details are not put in a message. Nothing here changes a grade or a record by itself." },
                  ]
                : []),
            ]}
          />
        )}

        {(can("meeting.host") || can("meeting.book")) && (
          <Guide
            title="Meetings with parents"
            description="Slots parents book themselves, and meeting requests."
            steps={[
              ...(can("meeting.host")
                ? [
                    { title: "Open slots", body: "Meetings: open appointment slots for an audience such as a class. A full slot is refused and drops out of the list." },
                    { title: "Answer requests", body: "Parents can also ask for a meeting; accept or decline with a note, which the parent is sent." },
                  ]
                : []),
              ...(can("meeting.book")
                ? [{ title: "Book", body: "Meetings: book an open slot for your own child, or ask for a meeting. Both sides are told of every booking and cancellation." }]
                : []),
            ]}
          />
        )}

        {(can("task.assign") || can("poll.manage") || can("form.manage") || can("discussion.moderate")) && (
          <Guide
            title="Tasks, polls, forms and discussion"
            description="The engagement tools, for the staff who run them."
            steps={[
              ...(can("task.assign") && mod("task") ? [{ title: "Tasks", body: "Assign work with an optional deadline; each assignee updates their own progress, comments and can attach a file (PDF, JPEG or PNG, up to 10 MB). Only the person who set the task and the assignee can open it, and once the task is closed its files no longer change." }] : []),
              ...(can("poll.manage") && mod("poll") ? [{ title: "Polls", body: "One vote per person. Once anyone has voted, the question and options are fixed — close the poll and post a corrected one instead." }] : []),
              ...(can("form.manage") && mod("form") ? [{ title: "Forms", body: "Build a survey and read the responses. You see the responses to forms YOU created; the principal and school admin can see any form's. An anonymous form is genuinely anonymous: who responded is not linked to what they answered." }] : []),
              ...(can("discussion.moderate") && mod("discussion") ? [{ title: "Discussion", body: "Create topic groups. Anyone can report a post; you can remove posts and comments." }] : []),
            ]}
          />
        )}

        {(can("privacy.erasure.review") || can("privacy.compliance.manage") || can("privacy.archive.manage")) && (
          <Guide
            title="Privacy and compliance"
            description="Data requests, breaches and archives."
            steps={[
              ...(can("privacy.erasure.review")
                ? [
                    { title: "Export a record", body: "Students → the pupil: export their complete record when a family asks for it. The export is recorded." },
                    { title: "Review an erasure", body: "Admin → Privacy: erasure is reviewed, not automatic: financial records, and for staff the statutory employment and payroll record, are kept because the law requires it." },
                  ]
                : []),
              ...(can("privacy.compliance.manage")
                ? [{ title: "Record a breach", body: "Admin → Compliance: record when the school became aware — the GDPR 72-hour clock runs from then and cannot be edited. Not notifying is lawful only as a recorded decision; silence past 72 hours shows as overdue." }]
                : []),
              ...(can("privacy.archive.manage")
                ? [{ title: "Archive", body: "Admin → Archives: choose the term or session from the list — it is the choice, not the label, that bounds what the archive contains." }]
                : []),
            ]}
          />
        )}

        {(can("security.elevation.request") || can("security.elevation.approve")) && (
          <Guide
            title="Temporary access"
            description="Borrow a permission for a task instead of holding it permanently."
            steps={[
              ...(can("security.elevation.request")
                ? [{ title: "Request", body: "Admin → Security: ask for a specific permission for a stated time. A different senior approves it, and it expires on its own." }]
                : []),
              ...(can("security.elevation.approve")
                ? [
                    { title: "Approve", body: "Decide requests from others — never your own." },
                    { title: "Hand over a duty", body: "Lend a permission you hold to a colleague for cover, without being asked. It is active at once and can be revoked. The approving half of any two-person rule (fee approval, salary approval, role management) can never be lent." },
                  ]
                : []),
            ]}
          />
        )}

        {can("billing.read") && !isPlatform && (
          <Guide
            title="Billing & subscription"
            description="How your school pays for the platform — and earns from it."
            steps={[
              { title: "Per-seat pricing", body: "You pay per active student. Choose per-term (3 months) or per-session billing — a session is your school's whole academic year, 9 months billed because holidays are not charged, and it is 15% off against paying term by term. The session price is the same wherever your school is; the per-term price is that figure divided by however many terms your year has, so a two-semester school pays more per term and exactly the same per session. Adding students mid-period accrues a small seat top-up you can settle any time — it's added to your next renewal otherwise." },
              { title: "Currencies & auto-renew", body: "The Billing page lists the currencies your school can be charged in and says plainly which of them the payment provider can settle today — pick one it can, and it will offer an alternative when your own is not yet enabled. Every tier is sold in every currency we price; none is restricted to one. After a card payment you can switch on auto-renew — the saved card is charged just before your period lapses." },
              { title: "Buy one module instead of a whole tier", body: "Billing: the add-on shop lists the modules your plan does not include, priced per active student and PRORATED to the time left in your cycle — so buying three weeks before renewal costs three weeks. It bills in full at each renewal and is shown in the quote beforehand. You can cancel it yourself: billing stops at once and the module stays until the period you paid for ends. Upgrading to a tier that includes it absorbs the add-on rather than charging twice." },
              { title: "Renewal & grace", body: "You'll see a renewal banner from 14 days out. If a payment lapses, you keep full access for a grace window (7 days by default); after that the school runs on the Standard core until payment — nothing is ever deleted, and paying restores your plan instantly." },
              { title: "Refer a school, earn a term", body: "Billing → Refer a school: share your referral code or link. When the school you referred makes its first paid subscription, BOTH schools automatically get one term (3 months) free — no cap, and every reward shows in your billing history." },
              { title: "Message credits", body: "To reach parents by SMS or WhatsApp (not just in-app/email), buy a message-credit bundle on the Billing page — each SMS/WhatsApp delivery uses one credit, and credits never expire while you're subscribed." },
              { title: "See what your school stores", body: "Billing → Storage used: how much your school keeps on the platform's storage, by kind — document vault, admission documents, lesson recordings, approval attachments, discipline evidence, session archives, lesson materials and videos, assessment uploads, task files and applicants' CVs — with the number of files in each. Some older files and some features never recorded a size; they are counted separately as “size not recorded” rather than as zero. The cost shown is what the platform pays to keep them, for your information: storage is not billed to your school." },
              { title: "What removes files automatically", body: "Lesson recordings go at the end of the school year they were taught in; approval attachments (sick notes included) six years after the request is decided; a declined applicant's admission documents 90 days after the decision; an unsuccessful job applicant's CV six months after they were turned down; and an upload that was started but never finished after 24 hours. Documents older than a year move to cheaper archive storage automatically and open exactly as before." },
            ]}
          />
        )}

        {can("billing.read") && mod("group") && !isPlatform && !isStudent && !isParent && (
          <Guide
            title="Group console — multi-school proprietors"
            description="For directors appointed over a group of campuses."
            steps={[
              { title: "One dashboard, every campus", body: "Group shows cross-campus aggregates — enrolment, attendance, collection — never individual student records. Directorship is granted by the platform operator." },
            ]}
          />
        )}

        {isPlatform && (
          <Guide
            title="Platform operations"
            description="Running the platform (owner and platform staff)."
            steps={[
              { title: "Know the consoles", body: "Operator is the hub: provisioning, onboarding review and platform settings. Tenant registry is the per-school management list (subscription, status, grace, accounts, exports). School directory is the read-only register of every school — owners, contacts, billing at a glance; click through for a full profile. Platform audit is the cross-tenant action log." },
              { title: "Onboard schools", body: "Operator: review public onboarding requests, then Approve & provision — the form pre-fills from the request and the founding admins receive set-password invite links by email (passwords never travel)." },
              { title: "Watch the red banner", body: "Lapsed schools appear in the red billing banner and the daily alert digest. Open the school in the Tenant registry to extend, comp or restore — paying restores the plan automatically." },
              { title: "Money-safety alerts find you", body: "Chargeback disputes on platform revenue alert you the moment they open; a school hitting 3 disputes in 30 days escalates (gateway-suspension risk). The nightly reconciliation sweep re-checks the gateway's settled charges against the ledger — if it ever recovers a missed payment you're told, because that means webhook delivery is unhealthy. A manual sweep is one call away." },
              { title: "Support without power-grabs", body: "You can look up a school\u2019s user accounts and clear login lockouts for support. Credential resets, impersonation and student-data exports are owner-only, step-up gated and fully audited." },
              { title: "Hiring platform staff (owner only)", body: "Operator → Platform staff: invite a manager by name and email. They are created with two-factor authentication mandatory. You get a set-password LINK and a one-time password \u2014 use either, and hand it over yourself if the console says the email was not sent. Both expire in 7 days; \u201cResend invite\u201d issues a fresh pair and kills the old one." },
              { title: "A manager\u2019s standing role is the bare floor", body: "By default a manager can view tenants and read notifications. Nothing else. Every real duty \u2014 provisioning, onboarding triage, audit reads, account unlock, grace, plan changes \u2014 is LENT to them for a fixed window and expires on its own. The staff list shows exactly what each person holds today and how many days remain." },
              { title: "Taking a duty back", body: "Revoking a single grant applies on that manager\u2019s very next request \u2014 they do not have to sign out. \u201cHand back all duties\u201d does the lot in one click, which is what you want when someone leaves or loses a laptop; it leaves the account working, so disabling it is a separate, deliberate decision." },
              { title: "What can never be lent", body: "Impersonation, credential resets, pricing, plan credentials, student records and hiring staff are not delegable at all \u2014 lending one for a week is giving it away. They stay with you." },
              { title: "Rehearse the restore", body: "Backups are automatic (14-day point-in-time recovery plus weekly/monthly archives), but an untested backup is not a backup — run the restore drill on the documented cadence. It restores into a throwaway database and proves the data comes back WITH row-level security and tenant isolation intact. See docs/RUNBOOK-BACKUP-RESTORE.md." },
              { title: "The dashboard is your analytics", body: "Dashboard: cross-tenant business metrics (schools, MRR, growth, onboarding funnel) plus fleet-wide games adoption — aggregate counts only, never player identities." },
              { title: "Storage across the platform", body: "The Storage card on the dashboard and Operator → Storage show what every school stores: the platform total and its estimated monthly cost, and each school's size, file count, files with no recorded size, largest kind of file, pupils on roll and storage PER PUPIL. “Typical” is the median per-pupil figure across schools; a school is flagged HEAVY at three times typical and at least 1 GB in all — sort by “Heaviest per pupil” to find a small school storing far more than its size explains. Figures are counted once and reused for 10 minutes; the page says when they were counted." },
              { title: "Storage cost against what a school pays", body: "The storage estimate is in US dollars. It is compared with a school's subscription price ONLY when that school is billed in dollars — the platform holds no exchange rate and never invents one, so for every other currency the column says “not compared” and why. A school's own page (Operator → a school) has a Storage card with its live breakdown, its per-pupil figure against the typical, and what removes each kind of file." },
              { title: "Webhook inbox", body: "Operator \u2192 Webhook inbox lists every card-gateway delivery that needs a person: one whose processing FAILED (with the reason) or one stuck mid-processing because the server stopped. Replay (it asks for your password, because it can record a payment) sends it down the same path the webhook takes; a payment already recorded is never recorded twice, and every replay is in the audit log under your name. A delivery that was processed is not run again when the gateway re-sends it." },
              { title: "Background jobs you can run", body: "Operator → Jobs lists every scheduled job with its last run, what it did and any failure or backlog. The file-retention sweeps run nightly — abandoned uploads, approval attachments past six years, and unsuccessful applicants' CVs past six months — and each has “Run now”. A deliberately removed lesson recording is also cleared from the playback cache, and that outcome is in the audit log." },
            ]}
          />
        )}

        {can("scholarship.admin") && (
          <Guide
            title="Scholarship administration (platform owner)"
            description="Running platform-sponsored scholarships end to end."
            steps={[
              { title: "Create & fund programmes", body: "Scholarship admin: create a programme with a category (General Science, Art, Community Development, Mathematics or Special), an application window, and 1st/2nd/3rd prize amounts. Open it and every school sees it." },
              { title: "Applications arrive fully approved", body: "A student's request only reaches your queue after their class supervisor, guardian (whose approval is the consent) and principal have each approved. The application carries verified signals — grades, attendance, fees, discipline, tasks — for your judgement, never a verdict." },
              { title: "Qualify candidates for the exam", body: "Mark the candidates you accept as QUALIFIED — they and their guardians are notified that an exam is coming." },
              { title: "Schedule & announce the exam", body: "Set the exam mode — online CBT (author the questions inline; a timed exam is published per school for qualified candidates only), the games arena (a cross-school event is opened for them), or a physical exam — plus the date and venue, then Announce: every candidate and guardian is notified with how to sit it." },
              { title: "Collect results & award the best three", body: "After the exam, Collect results pulls each candidate's score onto their application and ranks the queue. Award 1st, 2nd and 3rd (each position once; three awards max) — the prize is credited straight against the student's school-fee invoice and the family is congratulated automatically." },
            ]}
          />
        )}

        {can("platform.pricing.manage") && (
          <Guide
            title="Platform revenue (owner-only)"
            description="Pricing, fees and growth levers."
            steps={[
              { title: "Set plan pricing", body: "Operator → Plan pricing: per-tier per-seat prices in naira and dollars. What you save here is exactly what checkout charges and the public homepage shows — marketing can never drift from the bill." },
              { title: "Fee-collection take-rate", body: "Operator → Platform fees: the convenience fee on schools' online fee collection (flat + percentage + cap). Each school chooses whether the parent or the school bears it; it's always shown to the payer before they pay." },
              { title: "Revenue & cost", body: "Revenue & cost in the menu: what each school pays you beside what it costs you to serve, month by month, with the schools that cost more than they pay listed first. Enter your own supplier prices once (messages, storage, hosting, gateway fees) under What it costs you; until you do, every cost reads zero. Figures are recalculated every night and on demand, and a month that has ended keeps the prices it closed with. Margin is worked out in the platform's own currency only — income in another currency is shown apart, never converted." },
              { title: "Promos & agents", body: "Operator → Growth: percent-off promo codes for a school's first charge, and agent (reseller) codes that accrue a commission when an attributed school first pays." },
              { title: "Hire platform staff", body: "Operator → Platform staff: appoint manager_admins to run delegable duties (onboarding, registry, support). Owner powers — impersonation, credentials, pricing, student data — can never be delegated or self-granted." },
            ]}
          />
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Need more help?</CardTitle>
            <CardDescription>
              Ask your school administrator first — they control accounts, roles and modules for your school.
              School administrators can reach the platform team through their onboarding contact.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    </AppShell>
  );
}
