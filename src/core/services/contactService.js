import { Linking } from 'react-native';
import { supabase } from '../config/supabase';
import { useAlertStore } from '../../shared/hooks/useAlertStore';

/**
 * Real contact numbers only — no dummy fallbacks.
 *
 * Area admin number: areas.admin_phone (set by the super admin in Area Management),
 * else the phone on the profile of the administrator assigned to that area.
 */

const cache = new Map(); // areaName -> { phone, name, at }
const CACHE_MS = 5 * 60 * 1000;

export const cleanPhone = (value) => String(value || '').replace(/[^0-9+]/g, '');

export const isUsablePhone = (value) => cleanPhone(value).replace(/\D/g, '').length >= 3;

export const contactService = {
  /** @returns {Promise<{ phone: string|null, name: string|null }>} */
  async getAreaAdminContact(areaName) {
    const key = String(areaName || '').trim();
    if (!key) return { phone: null, name: null };
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return { phone: hit.phone, name: hit.name };

    let phone = null;
    let name = null;
    try {
      const { data: area } = await supabase
        .from('areas')
        .select('id, admin_phone')
        .eq('name', key)
        .eq('is_active', true)
        .maybeSingle();
      phone = isUsablePhone(area?.admin_phone) ? cleanPhone(area.admin_phone) : null;

      if (area?.id) {
        const { data: admin } = await supabase
          .from('administrators')
          .select('profiles:user_id(full_name, phone)')
          .eq('area_id', area.id)
          .limit(1)
          .maybeSingle();
        name = admin?.profiles?.full_name || null;
        if (!phone && isUsablePhone(admin?.profiles?.phone)) phone = cleanPhone(admin.profiles.phone);
      }
    } catch (e) {
      console.warn('[ContactService] area admin lookup failed:', e?.message);
    }

    cache.set(key, { phone, name, at: Date.now() });
    return { phone, name };
  },

  /**
   * Central Vihar helpdesk (super admin) — system_settings central_helpdesk_name / _phone,
   * changed by the super admin in Configuration → Central Helpdesk Contact.
   * @returns {Promise<{ phone: string|null, name: string|null }>}
   */
  async getCentralHelpdesk({ fresh = false } = {}) {
    const hit = cache.get('__central__');
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return { phone: hit.phone, name: hit.name };
    let phone = null;
    let name = null;
    try {
      const { data } = await supabase
        .from('system_settings')
        .select('key, value')
        .in('key', ['central_helpdesk_phone', 'central_helpdesk_name']);
      (data || []).forEach((row) => {
        const raw = row.value && typeof row.value === 'object' ? row.value.phone ?? row.value.name : row.value;
        if (row.key === 'central_helpdesk_phone' && isUsablePhone(raw)) phone = cleanPhone(raw);
        if (row.key === 'central_helpdesk_name' && String(raw || '').trim()) name = String(raw).trim();
      });
    } catch (e) {
      console.warn('[ContactService] helpdesk lookup failed:', e?.message);
    }
    cache.set('__central__', { phone, name, at: Date.now() });
    return { phone, name };
  },

  /** Super admin only: change the central helpdesk contact (validated + audited on the server). */
  async setCentralHelpdesk(name, phone) {
    const { data, error } = await supabase.rpc('super_admin_set_helpdesk_contact', {
      p_name: name,
      p_phone: phone,
    });
    if (!error) cache.delete('__central__');
    return { data, error };
  },

  /** Area admin if the area has a number, else the central helpdesk. */
  async getBestAdminContact(areaName) {
    const area = await this.getAreaAdminContact(areaName);
    if (area.phone) return { ...area, isHelpdesk: false };
    const central = await this.getCentralHelpdesk();
    return { ...central, isHelpdesk: Boolean(central.phone) };
  },

  /**
   * Dial a number, or explain clearly why it cannot be dialled (never a fake number).
   * @param {string|null} phone
   * @param {string} whoIsMissing e.g. "your area admin"
   */
  async call(phone, whoIsMissing = 'this contact') {
    if (!isUsablePhone(phone)) {
      const isAdmin = /admin/i.test(whoIsMissing);
      useAlertStore.getState().showAlert({
        title: 'Number not set',
        message: /helpdesk/i.test(whoIsMissing)
          ? 'The central helpdesk number has not been set yet. The Super Admin can add it under Configuration → Central Helpdesk Contact.\n\nIn danger, call 112 (Police) or 181 (Abhayam).'
          : isAdmin
          ? `The phone number for ${whoIsMissing} has not been added yet. Please ask the Super Admin to add it in Area Management.\n\nIn danger, call 112 (Police) or 181 (Abhayam).`
          : `No phone number is saved for ${whoIsMissing}. Add it in your Profile.\n\nIn danger, call 112 (Police) or 181 (Abhayam).`,
        type: 'WARNING',
      });
      return false;
    }
    try {
      await Linking.openURL(`tel:${cleanPhone(phone)}`);
      return true;
    } catch {
      return false;
    }
  },
};

/** Look up the sevika's area admin and dial, or explain that the number is missing. */
// Falls back to the central helpdesk when the area has no admin number yet.
export const callAreaAdmin = async (areaName) => {
  const { phone } = await contactService.getBestAdminContact(areaName);
  return contactService.call(phone, 'your area admin');
};

export const callCentralHelpdesk = async () => {
  const { phone } = await contactService.getCentralHelpdesk();
  return contactService.call(phone, 'the central helpdesk');
};
