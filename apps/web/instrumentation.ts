// Runs once when the server starts.
//
// Showroom pushes after the response. After a plot's status changes, its project's
// plots are POSTed to the project's 3D showroom (packages/services/src/showroom-push.ts).
// That always goes to Next's `after()`, so nobody waits for the showroom: a push lost
// because the host stopped the function early is repaired by the next push, or by the
// hold-expiry job, which pushes every linked project again.
//
// Booking mail after the response. A booking waiting, confirmed or cancelled sends
// mail, and by default the person who did it waits for the mail server (up to 4 s):
// on a serverless function nothing is guaranteed to run once the response has gone.
// With BOOKING_MAIL_AFTER_RESPONSE=1 the mail is handed to Next's `after()` instead
// and nobody waits for it. Off by default because it only works where the host keeps
// the function alive until `after()` has finished: switch it on, then confirm on a
// deploy preview that a booking's emails still arrive. Off again if they do not.
export async function register() {
  // The imports stay INSIDE this check, not after an early return: Next also builds
  // this file for the edge runtime, and only a branch it can see is dead is left out
  // of that build. showroom-push reaches the database driver, which needs `fs`.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ after }, { setShowroomPushScheduler }] = await Promise.all([
      import("next/server"),
      import("@desire/services/showroom-push"),
    ]);
    setShowroomPushScheduler((task) => after(task));

    if (process.env.BOOKING_MAIL_AFTER_RESPONSE === "1") {
      const { setBookingMailScheduler } = await import("@desire/services/booking-mail");
      setBookingMailScheduler((task) => after(task));
    }
  }
}
