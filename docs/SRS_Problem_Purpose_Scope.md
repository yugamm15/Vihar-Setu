# Jinaarya Vihar Setu — SRS: Problem Definition, Purpose and Scope

## 1. Problem Definition

In the Jain tradition, Sadhvijis (Jain nuns) perform **Vihar**: they travel only on foot from one place (Upashray, Tirth, village or city) to another. They do not use vehicles, do not travel after sunset and do not carry mobile phones or money. To protect them on the road, lay women of the Jain community, called **Vihar Sevikas**, walk with them, usually starting early in the morning. The Sevika carries the phone, not the Sadhviji.

Today this safety work is managed manually through phone calls and WhatsApp messages. This causes the following problems:

1. **No real-time visibility** – The organising group (Jinaarya Vihar Seva) and its area administrators cannot see where a Vihar group is, whether it is moving, whether it has stopped, or whether it is safe.
2. **No detection of route deviation** – If the group takes a wrong turn, gets lost, or is forced off the route, nobody is informed until someone calls manually.
3. **No detection of unusual stops** – If a Sevika or Sadhviji is injured, faints, or is stopped by someone, a long unplanned halt goes unnoticed.
4. **Slow and unstructured emergency response** – In an accident, harassment, theft or medical emergency, the Sevika must find and call the right person herself. There is no fixed call chain, no record of who was informed and no confirmation that someone responded.
5. **Poor network and phone failures** – Vihar routes often pass through highways and rural roads with weak or no mobile data. If the phone's battery dies or the phone is lost, nobody knows the last location.
6. **Volunteer handover (Sub-Vihar) is not tracked** – A long Vihar is walked in shifts by different Sevikas. When responsibility passes from one Sevika to another, there is no record of who is responsible for the group at that moment.
7. **No verified volunteer identity** – There is no central, verified list of approved Sevikas with their emergency contact, blood group and area.
8. **Language barrier** – Many Sevikas are older or non-technical users who are more comfortable in Gujarati or Hindi than in English.
9. **No records or reports** – There is no history of Vihars, emergencies, response times or volunteer activity for review and improvement.

**Problem statement:** *There is no dedicated, reliable and easy-to-use system that tracks a Sadhviji's Vihar in real time, automatically detects danger (route deviation, unusual stops, low battery, loss of contact), lets the accompanying Sevika raise an SOS in one action, and makes sure the responsible administrators are informed and respond, even when mobile data is weak or unavailable.*

---

## 2. Purpose

### 2.1 Purpose of this document

This Software Requirements Specification (SRS) describes the requirements of **Jinaarya Vihar Setu** (Version 1.0). It defines what the system must do (functional requirements), how well it must do it (non-functional requirements), who uses it, and the limits it works within.

This document is intended for:
- The **project guide and examiners**, to evaluate the project.
- The **developers**, as the reference for design, development and testing.
- The **Jinaarya Vihar Seva organisation** (administrators and Super Administrator), to confirm that the system meets their operational needs.

### 2.2 Purpose of the system

The purpose of Jinaarya Vihar Setu is to **improve the safety of Jain Sadhvijis and their accompanying Vihar Sevikas during Vihar** by:

1. Giving administrators **live location and safety status** of every active Vihar in their area.
2. **Automatically detecting** route deviation, prolonged unplanned stops, low battery and loss of contact, and warning the Sevika and the administrators.
3. Allowing the Sevika to raise an **SOS emergency** with a single press-and-hold action, and to call police (112) or the women helpline (181) directly.
4. **Escalating emergencies** through a fixed administrator call chain (Admin 1 → Admin 2 → Admin 3) until someone acknowledges and resolves it.
5. Continuing to work under **poor or no internet**: storing data offline and sending an SMS with the last known location when data is not available.
6. Keeping a **verified register of Sevikas** and administrators through an approval process.
7. Keeping a **complete history and audit trail** of Vihars, emergencies and administrative actions for review and reporting.
8. Being usable by non-technical users through a **simple interface in Gujarati, Hindi and English**.

The automatic safety rules (SOS, deviation, stationary check, battery rules, escalation) are fixed, rule-based logic. Any AI feature is advisory only and can never delay or override these safety rules.

---

## 3. Scope

### 3.1 Product overview

**Jinaarya Vihar Setu** is an **Android mobile application** (React Native) with a **cloud backend** (Supabase – PostgreSQL with Row Level Security, Authentication and Realtime). The pilot operating area is **Surat, Gujarat**, and the system is designed so that more cities and areas can be added later.

### 3.2 Users of the system

| User role | Description |
|---|---|
| **Vihar Sevika (Sevak)** | Volunteer who walks with the Sadhviji and carries the phone. Starts and runs the Vihar, raises SOS, takes holds and hands over duty. |
| **Area Administrator (Admin)** | Monitors live Vihars of their area, receives alerts, calls the Sevika, acknowledges and resolves emergencies, approves Sevika requests. Up to 3 per area, in a call-chain order. |
| **Super Administrator** | Manages the whole platform: users, administrators, areas, safety thresholds, policies, announcements, reports and audit logs. |

### 3.3 In scope (what the system will do)

**A. Account and profile**
- OTP-based login (email / mobile) and new user registration.
- New Sevikas are kept in **Pending** status until approved by an administrator; accounts can be Approved, Rejected, Disabled or permanently deleted (by the Super Administrator only).
- Role-based dashboards for Sevika, Administrator and Super Administrator; the role is decided by the server, never by the app.
- Profile with name, phone, area, blood group, emergency contact (one-tap call) and preferred language.
- Full interface in **Gujarati, Hindi and English**, changeable at any time.

**B. Vihar management (Sevika)**
- Create a Vihar by selecting source and destination from Upashray / Tirth presets or a map location.
- Planned route with distance and estimated time, shown on a map.
- Vihar lifecycle: Planned → Active → Completed / Cancelled.
- **Live GPS tracking** during an active Vihar only (location, speed, accuracy, battery level, network status), with battery-aware tracking intervals.
- **Hold** for planned stops (e.g. rest at Upashray, Gochari) with a reason; stationary alarms pause during a hold while SOS stays active.
- **Sub-Vihar handover**: transfer duty to another verified Sevika, with exactly one responsible Sevika at a time.
- Vihar history with route and status.

**C. Safety monitoring and emergency**
- **Route deviation detection** in levels (warning → alarm → emergency) based on distance from the planned route, with automatic clearing when the group returns to the route.
- **Stationary watchdog**: if the group does not move for a set time without a hold, the app asks "Are you safe?"; no reply escalates to the administrators.
- **Low battery** warnings to the Sevika and administrators.
- **SOS** by a 2-second press-and-hold, including a silent SOS option; direct call buttons for 112 (Police), 181 (Women Helpline) and the administrator.
- **Emergency escalation** to the area administrators in order (Admin 1 → 2 → 3) with record of each attempt, and Acknowledge / Resolve / False-alarm workflow.
- **Offline support**: location and events are queued on the phone and synced later without duplicates; if there is no data, SOS sends an **SMS with the last known location** (Google Maps link).
- Voice and vibration alerts in the user's language.

**D. Administrator features**
- Dashboard with active Vihars and counts by safety status (Safe, Warning, On Hold, Offline, Emergency).
- Live map and detail view of each Vihar (location, path, speed, battery, last update).
- Alerts inbox and emergency handling; direct call to the Sevika.
- Approve or reject Sevika registration requests.

**E. Super Administrator features**
- User and administrator management, role assignment and area management.
- Configuration of safety thresholds (deviation distance, stationary time, GPS interval, battery limits, etc.) per area; no hard-coded values.
- Emergency monitoring, Vihar management, announcements / broadcast messages.
- Reports and analytics (users, Vihars, emergencies, safety) with CSV export.
- Audit logs, platform health and governance screens.

**F. Security and privacy**
- Row Level Security on all tables: each user sees only the data they are allowed to see.
- Live location is shared **only during an active Vihar** and **only with administrators of the same area**.
- Every administrator view of a Sevika's live location and every important action is recorded in the **audit log**.

**G. Testing support**
- A **Simulation (demo) screen** that replays deviation, stationary, low-battery and offline-SMS situations for testing and demonstration.

### 3.4 Out of scope (what the system will not do)
- It is **not** an iOS or web application; only Android is supported in this version.
- It does **not** provide turn-by-turn navigation like Google Maps; it shows the planned route and checks deviation from it.
- It does **not** replace police, ambulance or other emergency services; it only helps to contact them faster.
- It does **not** guarantee delivery of notifications, calls, SMS or background tracking, because Android may stop background apps, and GPS and mobile networks can fail. Manual buttons are always provided as a fallback.
- Sadhvijis do **not** use the app themselves; it is used by the accompanying Sevika.
- It does **not** track location outside an active Vihar.
- It does **not** handle donations, payments, Chaturmas scheduling or general community/social features.
- AI features are **advisory only** and do not make safety decisions.

### 3.5 Benefits
- Faster response in emergencies through automatic detection and a fixed escalation chain.
- Real-time peace of mind for the organisation and families.
- Works in low-network areas through offline storage and SMS fallback.
- Clear accountability through verified volunteers, Sub-Vihar handover records and audit logs.
- Easy to use for non-technical users in their own language.
