# Calendar workspace visual review

[Open the authenticated comparison gallery](index.html). It pairs the prior Calendar review with the revised signed workspace at 1920 × 1080, 1440 × 900, 768 × 1024, and 390 × 844 in light and dark. The gallery also shows compact calendar navigation and quick creation, desktop search and settings, and the meeting workflow. The signed deployments use separate synthetic fixtures, so compare workspace structure rather than event counts.

On larger screens, the full-width New event action leads the calendar navigation pane. Invitations and Find a meeting time remain easy to find. My calendars owns the add control, and Calendar settings groups working hours, import, export, subscriptions, and devices. The date toolbar keeps date navigation, view selection, and search together. Search takes keyboard focus when opened and returns it when dismissed.

Tablet and mobile use Day by default. Browse calendars opens the mini-calendar and calendar collection on demand. The date toolbar and New event remain above the main grid. The pending invitation count uses authorized native invitation data and counts only awaiting responses. The screenshot fixture exercises the empty inbox.

Signed Compose verified the exact frontend entry digest, successful authorized API access, persisted calendars and events after replacement, date-range search and focus return, working settings entry points, the invitation inbox, and the transition from an available slot to the full event editor. For each viewport, the browser checked that the calendar starts within the first 45% of the viewport and that there is no page-level horizontal overflow. The previous functional browser regression also covered editing, resizing, recurrence, reminders, attendee lookup and invitation behavior. These runs did not requalify production or Restricted K3s.

The interaction review used [Google Calendar date navigation](https://support.google.com/calendar/answer/6110849?hl=en) and the [Outlook meeting workflow](https://support.microsoft.com/en-us/outlook/training/manage-your-calendar-and-contacts-in-outlook) as references. The implementation uses the Public Styling SDK and a reusable icon-only Menu trigger.

Owner visual approval is required before integration. Persistent owner-dev was outside this qualification.

Signed Calendar candidate frontend digest: `sha256:6af81d317308758f0276eaddcc7fae3ab6e5bebff84e06b2ec8650a69f78def3`.
