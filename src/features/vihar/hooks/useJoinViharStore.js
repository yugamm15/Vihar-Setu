import { create } from 'zustand';
import { viharService } from '../services/viharService';
import { normalizeInviteCode } from '../services/inviteLink';

/**
 * "Join a Vihar by code" state, shared by the deep-link handler (AppNavigator),
 * the Join button and the Join dialog.
 */
export const useJoinViharStore = create((set) => ({
  visible: false,
  code: '', // pre-filled code (from a link), '' when opened by hand
  fromLink: false,
  joinRequests: [], // this sevika's requests still waiting for approval

  open: (code = '', fromLink = false) =>
    set({ visible: true, code: normalizeInviteCode(code), fromLink: Boolean(fromLink && code) }),
  close: () => set({ visible: false, code: '', fromLink: false }),

  loadJoinRequests: async () => {
    const { data } = await viharService.getMyJoinRequests();
    set({ joinRequests: data || [] });
    return data || [];
  },

  withdraw: async (invitationId) => {
    const { error } = await viharService.withdrawJoinRequest(invitationId);
    set((state) => ({ joinRequests: state.joinRequests.filter((r) => r.invitation_id !== invitationId) }));
    return { ok: !error };
  },
}));
