"use client";

// Hostel Management UI. Wardens / admins create hostels + rooms (with rent and
// custom fields), allocate students, see one-click bed availability, and schedule
// hostel fees (which post as invoice line items alongside academic fees).

import type { HostelDto, HostelAllocationDto, Serialized } from "@sms/types";
import { StudentPicker } from "@/components/people/StudentPicker";
import * as React from "react";
import { useRouter } from "next/navigation";
import { postSms, sendSms } from "@/components/game/play-ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { useFormat } from "@/components/shell/RegionProvider";
import { personLabel } from "@/lib/people";

import { NumberInput } from "@/components/ui/number-input";
type Hostel = Serialized<HostelDto>;
type Allocation = Serialized<HostelAllocationDto>;
type Student = { id: string; name: string; roles?: string[] };

export function HostelManager({
  hostels,
  allocations,
  students,
  staff = [],
  canManage,
  canCreate = canManage,
}: {
  hostels: Hostel[];
  allocations: Allocation[];
  students: Student[];
  staff?: Student[];
  canManage: boolean;
  /** Creating a hostel is admin-only; a warden manages their existing hostel. */
  canCreate?: boolean;
}) {
  // The SCHOOL's currency, not the platform's. `money` from `@/lib/format`
  // defaults to `PLATFORM_REGION.currency`, so this rendered in naira whatever
  // the school bills in — the region rides the session and `useFormat()` is how
  // a client island reaches it.
  const { money } = useFormat();
  const router = useRouter();
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [allocQ, setAllocQ] = React.useState("");
  // Matches the student OR the room, because "who is in B-04?" is asked as often as
  // "where does Adaeze sleep?".
  const shownAllocations = React.useMemo(() => {
    const n = allocQ.trim().toLowerCase();
    if (!n) return allocations;
    return allocations.filter((a) =>
      `${a.studentName} ${a.hostelName} ${a.roomNumber}`.toLowerCase().includes(n),
    );
  }, [allocations, allocQ]);

  // new hostel
  const [hName, setHName] = React.useState("");
  const [hType, setHType] = React.useState("MIXED");
  const [hWarden, setHWarden] = React.useState("");
  // new room (per hostel)
  const [roomFor, setRoomFor] = React.useState("");
  const [rNum, setRNum] = React.useState("");
  const [rCap, setRCap] = React.useState(2);
  const [rRent, setRRent] = React.useState(0);
  // allocate
  const [allocRoom, setAllocRoom] = React.useState("");
  const [allocStudent, setAllocStudent] = React.useState("") /* a person is CHOSEN, never pre-filled: a default pupil is how a bill or a file lands on the wrong child */;
  // schedule fees
  const [feeHostel, setFeeHostel] = React.useState("");
  const [feeDue, setFeeDue] = React.useState("");
  const [feeMsg, setFeeMsg] = React.useState<{ ok: boolean; text: string } | null>(null);

  const run = async (fn: () => Promise<{ ok: boolean; status: number; error: string | null }>, ok: string) => {
    setBusy(true);
    setMsg(null);
    const res = await fn();
    setBusy(false);
    if (res.ok) {
      setMsg(ok);
      router.refresh();
    } else {
      setMsg(res.error ?? "Request failed.");
    }
  };

  const allRooms = hostels.flatMap((h) => h.rooms.map((r) => ({ ...r, hostelName: h.name })));

  return (
    <div className="space-y-6">
      {msg && <p className="text-sm text-muted-foreground">{msg}</p>}

      {canCreate && (
        <Card>
          <CardHeader><CardTitle className="text-base">Create hostel</CardTitle></CardHeader>
          <CardContent className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5"><Label htmlFor="h-name">Name</Label><Input id="h-name" value={hName} onChange={(e) => setHName(e.target.value)} placeholder="Unity House" /></div>
            <div className="space-y-1.5">
              <Label htmlFor="h-type">Type</Label>
              <select id="h-type" value={hType} onChange={(e) => setHType(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                <option>MIXED</option><option>BOYS</option><option>GIRLS</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="h-warden">Warden</Label>
              <select id="h-warden" value={hWarden} onChange={(e) => setHWarden(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                <option value="">— none —</option>
                {staff.map((s) => <option key={s.id} value={s.id}>{personLabel(s)}</option>)}
              </select>
            </div>
            <Button disabled={busy || !hName} onClick={() => run(() => postSms("hostels", { name: hName, type: hType, wardenId: hWarden || null }), "Hostel created.")}>Create</Button>
          </CardContent>
        </Card>
      )}

      {hostels.map((h) => (
        <Card key={h.id}>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              {h.name} <Badge variant="secondary">{h.type}</Badge>
              {h.wardenName && <span className="text-xs font-normal text-muted-foreground">Warden: {h.wardenName}</span>}
              {canCreate && (
                <span className="ml-auto flex gap-1">
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
                    const name = prompt("New hostel name?", h.name);
                    if (name?.trim()) void run(() => sendSms("PUT", `hostels/${h.id}`, { name: name.trim() }), "Hostel renamed.");
                  }}>Rename</Button>
                  <Button variant="ghost" size="sm" className="text-destructive" disabled={busy} onClick={() => {
                    if (!confirm(`Delete "${h.name}"? Only possible while it has no rooms.`)) return;
                    void run(() => sendSms("DELETE", `hostels/${h.id}`), "Hostel deleted.");
                  }}>Delete</Button>
                </span>
              )}
            </CardTitle>
            <CardDescription>
              {/* One-click availability */}
              Beds: {h.availableBeds} available / {h.totalBeds} total ({h.occupiedBeds} occupied)
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {h.rooms.length > 0 && (
              <table className="w-full text-sm">
                <thead><tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">Room</th><th className="py-1 pr-3 font-medium">Type</th>
                  <th className="py-1 pr-3 font-medium">Rent</th><th className="py-1 pr-3 font-medium">Occupied</th>
                  <th className="py-1 font-medium">Available</th>{canManage && <th className="py-1 font-medium"></th>}
                </tr></thead>
                <tbody>
                  {h.rooms.map((r) => (
                    <tr key={r.id} className="border-b border-border/50">
                      <td className="py-1 pr-3">{r.roomNumber}</td><td className="py-1 pr-3">{r.roomType}</td>
                      <td className="py-1 pr-3">{money(r.rentMinor)}</td><td className="py-1 pr-3">{r.occupied}/{r.capacity}</td>
                      <td className="py-1"><Badge variant={r.available > 0 ? "secondary" : "outline"}>{r.available}</Badge></td>
                      {canManage && (
                        <td className="py-1">
                          <div className="flex gap-1">
                            <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
                              const roomNumber = prompt("Room number", r.roomNumber);
                              if (roomNumber === null || !roomNumber.trim()) return;
                              const capacity = prompt("Capacity (beds)", String(r.capacity));
                              if (capacity === null) return;
                              const rent = prompt("Rent (kobo)", String(r.rentMinor));
                              if (rent === null) return;
                              void run(() => sendSms("PUT", `hostels/rooms/${r.id}`, {
                                roomNumber: roomNumber.trim(),
                                capacity: Number(capacity),
                                rentMinor: Number(rent),
                              }), "Room updated.");
                            }}>Edit</Button>
                            <Button variant="ghost" size="sm" className="text-destructive" disabled={busy} onClick={() => {
                              if (!confirm(`Delete room ${r.roomNumber}? Only possible if it has never had an allocation.`)) return;
                              void run(() => sendSms("DELETE", `hostels/rooms/${r.id}`), "Room deleted.");
                            }}>Delete</Button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {canManage && (
              <div className="flex flex-wrap items-end gap-2 border-t border-border pt-3">
                <div className="space-y-1.5"><Label>Room #</Label><Input className="w-24" value={roomFor === h.id ? rNum : ""} onFocusCapture={() => setRoomFor(h.id)} onChange={(e) => { setRoomFor(h.id); setRNum(e.target.value); }} /></div>
                <div className="space-y-1.5"><Label>Capacity</Label><NumberInput className="w-20" min={1} value={rCap} onChange={(e) => setRCap(Number(e.target.value))} /></div>
                <div className="space-y-1.5"><Label>Rent (kobo)</Label><NumberInput className="w-28" min={0} value={rRent} onChange={(e) => setRRent(Number(e.target.value))} /></div>
                <Button variant="outline" disabled={busy || roomFor !== h.id || !rNum} onClick={() => run(() => postSms(`hostels/${h.id}/rooms`, { roomNumber: rNum, roomType: "SHARED", capacity: rCap, rentMinor: rRent }), "Room added.")}>Add room</Button>
              </div>
            )}
          </CardContent>
        </Card>
      ))}

      {canManage && allRooms.length > 0 && (
        <Card>
          <CardHeader><CardTitle className="text-base">Allocate a student</CardTitle></CardHeader>
          <CardContent className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5">
              <Label>Room</Label>
              <select aria-label="Room" value={allocRoom} onChange={(e) => setAllocRoom(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                <option value="">Select…</option>
                {allRooms.map((r) => <option key={r.id} value={r.id} disabled={r.available <= 0}>{r.hostelName} · {r.roomNumber} ({r.available} free)</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label>Student</Label>
              {/* Searched, not enumerated: the roster list is bounded, so a
    dropdown built from it would silently omit people. */}
<StudentPicker value={allocStudent} onChange={(id) => setAllocStudent(id)} seed={students} />
            </div>
            <Button disabled={busy || !allocRoom || !allocStudent} onClick={() => run(() => postSms("hostels/allocations", { roomId: allocRoom, studentId: allocStudent }), "Student allocated.")}>Allocate</Button>
          </CardContent>
        </Card>
      )}

      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Schedule hostel fees</CardTitle>
            <CardDescription>Raises rent as invoice line items for active allocations — collected alongside academic fees.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-end gap-2">
            <div className="space-y-1.5">
              <Label>Hostel</Label>
              <select aria-label="Hostel" value={feeHostel} onChange={(e) => setFeeHostel(e.target.value)} className="h-9 rounded-md border border-input bg-background px-3 text-sm">
                <option value="">All hostels</option>
                {hostels.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
              </select>
            </div>
            <div className="space-y-1.5"><Label>Due date</Label><Input type="date" value={feeDue} onChange={(e) => setFeeDue(e.target.value)} /></div>
            <Button disabled={busy || !feeDue} onClick={async () => {
              setBusy(true); setFeeMsg(null);
              const res = await postSms<{ pendingApproval?: boolean; invoicesCreated?: number; studentsBilled?: number; totalBilledMinor?: number }>(
                "hostels/fees/schedule",
                { hostelId: feeHostel || undefined, dueDate: new Date(feeDue).toISOString() },
              );
              setBusy(false);
              if (res.ok && res.data?.pendingApproval) {
                setFeeMsg({ ok: true, text: "Submitted for approval — a school admin or principal must approve this fee run before any invoice is posted (maker-checker). Track it under Approvals." });
              } else if (res.ok) {
                const d = res.data;
                const invoices = d?.invoicesCreated ?? 0;
                if (invoices === 0) {
                  setFeeMsg({ ok: true, text: "Fee run complete — but no invoices were raised (no active allocations in the selected scope, or rent is ₦0)." });
                } else {
                  setFeeMsg({ ok: true, text: `Done ✓ — raised ${invoices} invoice line item(s) totalling ${money(d?.totalBilledMinor ?? 0)} across ${d?.studentsBilled ?? 0} student(s). They now show on the students' invoices.` });
                }
                router.refresh();
              } else {
                setFeeMsg({ ok: false, text: res.error ?? "Request failed." });
              }
            }}>{busy ? "Scheduling…" : "Schedule fees"}</Button>
            {feeMsg && (
              <p className={`w-full text-sm ${feeMsg.ok ? "text-foreground" : "text-destructive"}`}>{feeMsg.text}</p>
            )}
          </CardContent>
        </Card>
      )}

      {allocations.length > 0 && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base">Current allocations</CardTitle>
              {/* Local narrowing of the list already on the page. The API also takes
                  ?q= for the same search, which is what the page uses when a school
                  has more beds than one response should carry. */}
              <input
                placeholder="Find a student…"
                className="w-48 rounded-md border bg-background p-1.5 text-sm"
                value={allocQ}
                onChange={(e) => setAllocQ(e.target.value)}
              />
            </div>
          </CardHeader>
          <CardContent>
            <table className="w-full text-sm">
              <thead><tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-1 pr-3 font-medium">Student</th><th className="py-1 pr-3 font-medium">Hostel</th>
                <th className="py-1 pr-3 font-medium">Room</th><th className="py-1 pr-3 font-medium">Rent</th>
                {canManage && <th className="py-1 font-medium"></th>}
              </tr></thead>
              <tbody>
                {shownAllocations.map((a) => (
                  <tr key={a.id} className="border-b border-border/50">
                    <td className="py-1 pr-3">{a.studentName}</td><td className="py-1 pr-3">{a.hostelName}</td>
                    <td className="py-1 pr-3">{a.roomNumber}</td><td className="py-1 pr-3">{money(a.rentMinor)}</td>
                    {canManage && <td className="py-1"><Button variant="outline" size="sm" disabled={busy} onClick={() => run(() => postSms(`hostels/allocations/${a.id}/vacate`, {}), "Vacated.")}>Vacate</Button></td>}
                  </tr>
                ))}
              </tbody>
            </table>
            {shownAllocations.length === 0 && (
              <p className="py-3 text-sm text-muted-foreground">No allocation matches &ldquo;{allocQ}&rdquo;.</p>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
