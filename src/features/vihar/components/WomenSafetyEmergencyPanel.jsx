import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Share } from 'react-native';
import { colors } from '../../../core/theme/colors';
import { typography } from '../../../core/theme/typography';
import { borderRadius, shadows, spacing } from '../../../core/theme/spacing';
import {
  SirenIcon,
  PhoneIcon,
  FlashlightIcon,
  ShieldIcon,
  CheckCircleIcon,
  AlertTriangleIcon,
  WomenSafetyShieldIcon,
} from '../../../shared/components/CustomSvgIcons';
import { policeEmergencyService } from '../services/policeEmergencyService';
import { locationTelemetryService } from '../services/locationTelemetryService';
import { contactService, isUsablePhone } from '../../../core/services/contactService';

export const WomenSafetyEmergencyPanel = ({
  activeVihar,
  activeEmergency,
  profile,
  onDisarm,
  isSirenActive = false,
  onToggleSiren,
  isStrobeActive = false,
  onToggleStrobe,
}) => {
  const [sharedCoords, setSharedCoords] = useState(false);
  const [deskContact, setDeskContact] = useState({ phone: null, name: null });

  // Real values only: live GPS fix first, then the SOS record, then the Vihar start point.
  const live = locationTelemetryService.lastPosition;
  const latitude = Number(live?.latitude ?? activeEmergency?.latitude ?? activeVihar?.source_lat);
  const longitude = Number(live?.longitude ?? activeEmergency?.longitude ?? activeVihar?.source_lng);
  const hasCoords = Number.isFinite(latitude) && Number.isFinite(longitude);
  const accuracy = Number(live?.accuracy);
  const battery = activeEmergency?.battery_percentage ?? locationTelemetryService.batteryPercentage;
  const emergencyPhone = isUsablePhone(profile?.emergency_contact_phone) ? profile.emergency_contact_phone : null;
  const emergencyName = profile?.emergency_contact_name || 'Emergency Contact';

  useEffect(() => {
    let alive = true;
    contactService.getBestAdminContact(profile?.area).then((c) => alive && setDeskContact(c));
    return () => {
      alive = false;
    };
  }, [profile?.area]);

  const handleCall = (number, who) => {
    if (!isUsablePhone(number)) {
      contactService.call(null, who);
      return;
    }
    policeEmergencyService.dialEmergencyNumber(number, {
      userId: profile?.id,
      viharId: activeVihar?.id,
      latitude: hasCoords ? latitude : null,
      longitude: hasCoords ? longitude : null,
      batteryPercentage: typeof battery === 'number' ? battery : null,
      notes: `Direct call initiated from emergency panel to ${number}`,
    });
  };

  const handleShareCoords = async () => {
    if (!hasCoords) return;
    try {
      await Share.share({
        message: `EMERGENCY – ${profile?.full_name || 'Vihar Sevika'} needs help during Vihar. Live location: https://maps.google.com/?q=${latitude},${longitude}`,
      });
      setSharedCoords(true);
      setTimeout(() => setSharedCoords(false), 3000);
    } catch {
      // user closed the share sheet
    }
  };

  return (
    <View style={[styles.emergencyContainer, shadows.prominent]}>
      {/* 1. Flashing Emergency Beacon Header */}
      <View style={styles.beaconHeader}>
        <View style={styles.pulseBeacon}>
          <SirenIcon size={24} color="#FFFFFF" />
        </View>
        <View style={styles.beaconTextCol}>
          <Text style={styles.beaconTitle}>CRITICAL EMERGENCY SOS ACTIVE</Text>
          <Text style={styles.beaconSub}>
            Live location is being sent to your area admin
          </Text>
        </View>
      </View>

      {/* 2. Live Coordinates & Telemetry Box */}
      <View style={styles.telemetryCard}>
        <View style={styles.telemetryRow}>
          <View style={styles.telemetryCol}>
            <Text style={styles.telemetryLabel}>GPS COORDINATES</Text>
            <Text style={styles.telemetryCoords}>
              {hasCoords ? `${latitude.toFixed(5)}° N, ${longitude.toFixed(5)}° E` : 'Waiting for GPS…'}
            </Text>
          </View>
          <TouchableOpacity
            activeOpacity={0.8}
            onPress={handleShareCoords}
            disabled={!hasCoords}
            style={styles.copyCoordsBtn}
          >
            <Text style={styles.copyCoordsText}>
              {sharedCoords ? 'SHARED' : 'SHARE GPS'}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.telemetryPillsRow}>
          <View style={styles.telemetryPill}>
            <Text style={styles.pillText}>
              GPS: {Number.isFinite(accuracy) ? `±${Math.round(accuracy)} m` : 'searching'}
            </Text>
          </View>
          <View style={styles.telemetryPill}>
            <Text style={styles.pillText}>
              Battery: {typeof battery === 'number' ? `${battery}%` : '—'}
            </Text>
          </View>
        </View>
      </View>

      {/* 3. Instant 1-Touch Emergency Direct Calling Grid */}
      <Text style={styles.sectionHeading}>INSTANT EMERGENCY DIRECT DIALERS</Text>
      
      <View style={styles.dialerGrid}>
        {/* 112 Police Control */}
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => handleCall('112', 'Police')}
          style={[styles.dialerCard, styles.dialerPolice]}
        >
          <View style={styles.dialerIconWrap}>
            <PhoneIcon size={20} color="#FFFFFF" />
          </View>
          <View style={styles.dialerTextCol}>
            <Text style={styles.dialerTitle}>112 POLICE CONTROL</Text>
            <Text style={styles.dialerSub}>All-India National Helpline</Text>
          </View>
          <Text style={styles.callActionText}>TAP TO CALL</Text>
        </TouchableOpacity>

        {/* 181 Abhayam Women Helpline Gujarat */}
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => handleCall('181', 'Abhayam')}
          style={[styles.dialerCard, styles.dialerAbhayam]}
        >
          <View style={styles.dialerIconWrap}>
            <WomenSafetyShieldIcon size={20} color="#FFFFFF" />
          </View>
          <View style={styles.dialerTextCol}>
            <Text style={styles.dialerTitle}>181 ABHAYAM HELPLINE</Text>
            <Text style={styles.dialerSub}>Gujarat Women 24x7 Safety</Text>
          </View>
          <Text style={styles.callActionText}>TAP TO CALL</Text>
        </TouchableOpacity>

        {/* Surat Vihar Central Desk */}
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => handleCall(deskContact.phone, 'your area admin')}
          style={[styles.dialerCard, styles.dialerViharDesk]}
        >
          <View style={styles.dialerIconWrap}>
            <PhoneIcon size={20} color="#FFFFFF" />
          </View>
          <View style={styles.dialerTextCol}>
            <Text style={styles.dialerTitle}>{deskContact.isHelpdesk ? 'CENTRAL HELPDESK' : 'AREA ADMIN'}</Text>
            <Text style={styles.dialerSub}>
              {deskContact.phone
                ? `${deskContact.name || profile?.area || 'Vihar desk'} · ${deskContact.phone}`
                : 'Number not added yet'}
            </Text>
          </View>
          <Text style={styles.callActionText}>TAP TO CALL</Text>
        </TouchableOpacity>

        {/* Registered Emergency Contact */}
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={() => handleCall(emergencyPhone, 'your emergency contact')}
          style={[styles.dialerCard, styles.dialerFamily]}
        >
          <View style={styles.dialerIconWrap}>
            <PhoneIcon size={20} color="#FFFFFF" />
          </View>
          <View style={styles.dialerTextCol}>
            <Text style={styles.dialerTitle}>{emergencyName.toUpperCase()}</Text>
            <Text style={styles.dialerSub}>{emergencyPhone || 'Add it in your Profile'}</Text>
          </View>
          <Text style={styles.callActionText}>TAP TO CALL</Text>
        </TouchableOpacity>
      </View>

      {/* 4. Physical Threat Deterrents */}
      <Text style={styles.sectionHeading}>PHYSICAL THREAT DETERRENTS</Text>
      <View style={styles.deterrentRow}>
        <TouchableOpacity
          activeOpacity={0.85}
          onPress={onToggleSiren}
          style={[
            styles.deterrentBtn,
            isSirenActive ? styles.deterrentBtnActive : styles.deterrentBtnInactive,
          ]}
        >
          <SirenIcon size={20} color={isSirenActive ? '#FFFFFF' : colors.statusEmergency} />
          <Text
            style={[
              styles.deterrentText,
              isSirenActive && styles.deterrentTextActive,
            ]}
          >
            {isSirenActive ? 'SIREN ACTIVE (ON)' : 'LOUD SIREN ALARM'}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          activeOpacity={0.85}
          onPress={onToggleStrobe}
          style={[
            styles.deterrentBtn,
            isStrobeActive ? styles.deterrentBtnStrobeActive : styles.deterrentBtnInactive,
          ]}
        >
          <FlashlightIcon size={20} color={isStrobeActive ? '#1A1A1A' : colors.gold} />
          <Text
            style={[
              styles.deterrentText,
              isStrobeActive && styles.deterrentTextStrobeActive,
            ]}
          >
            {isStrobeActive ? 'STROBE ACTIVE (ON)' : 'STROBE LIGHT'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* 5. Anti-Stalking Privacy & Encryption Notice */}
      <View style={styles.securityBadgeBox}>
        <WomenSafetyShieldIcon size={16} color={colors.gold} />
        <Text style={styles.securityBadgeText}>
          256-Bit Encrypted Vihar Telemetry • Anti-Stalking Safeguard Active
        </Text>
      </View>

      {/* 6. Disarm SOS Button */}
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={onDisarm}
        style={styles.disarmBtn}
      >
        <CheckCircleIcon size={18} color="#FFFFFF" />
        <Text style={styles.disarmBtnText}>DISARM SOS / I AM SAFE NOW</Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  emergencyContainer: {
    backgroundColor: '#780B0B',
    borderRadius: borderRadius.xl,
    padding: spacing.lg,
    borderWidth: 2,
    borderColor: '#FF5252',
    marginBottom: spacing.xl,
  },
  beaconHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginBottom: spacing.md,
  },
  pulseBeacon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#FF1744',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  beaconTextCol: {
    flex: 1,
  },
  beaconTitle: {
    ...typography.bodyMedium,
    color: '#FFFFFF',
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  beaconSub: {
    ...typography.caption,
    color: '#FFCDD2',
    fontSize: 11,
    marginTop: 2,
  },
  telemetryCard: {
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
    borderRadius: borderRadius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.15)',
  },
  telemetryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xs,
  },
  telemetryCol: {
    flex: 1,
  },
  telemetryLabel: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.goldLight,
    letterSpacing: 0.5,
  },
  telemetryCoords: {
    ...typography.bodyMedium,
    color: '#FFFFFF',
    fontWeight: '800',
    marginTop: 2,
  },
  copyCoordsBtn: {
    backgroundColor: 'rgba(201, 164, 76, 0.3)',
    paddingVertical: 6,
    paddingHorizontal: spacing.sm,
    borderRadius: borderRadius.xs,
    borderWidth: 1,
    borderColor: colors.gold,
  },
  copyCoordsText: {
    fontSize: 10,
    fontWeight: '800',
    color: colors.goldLight,
  },
  telemetryPillsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: spacing.xs,
  },
  telemetryPill: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    paddingVertical: 2,
    paddingHorizontal: 6,
    borderRadius: borderRadius.xs,
  },
  pillText: {
    fontSize: 10,
    color: '#FFCDD2',
    fontWeight: '600',
  },
  sectionHeading: {
    fontSize: 11,
    fontWeight: '800',
    color: '#FFE082',
    letterSpacing: 0.8,
    marginBottom: spacing.xs + 2,
    textTransform: 'uppercase',
  },
  dialerGrid: {
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  dialerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderRadius: borderRadius.md,
    borderWidth: 1.5,
  },
  dialerPolice: {
    backgroundColor: '#B71C1C',
    borderColor: '#FF5252',
  },
  dialerAbhayam: {
    backgroundColor: '#4A148C',
    borderColor: '#CE93D8',
  },
  dialerViharDesk: {
    backgroundColor: '#E65100',
    borderColor: '#FFB74D',
  },
  dialerFamily: {
    backgroundColor: '#263238',
    borderColor: '#90A4AE',
  },
  dialerIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.sm,
  },
  dialerTextCol: {
    flex: 1,
  },
  dialerTitle: {
    ...typography.caption,
    color: '#FFFFFF',
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  dialerSub: {
    fontSize: 11,
    color: 'rgba(255, 255, 255, 0.8)',
    marginTop: 1,
  },
  callActionText: {
    fontSize: 10,
    fontWeight: '900',
    color: '#FFFFFF',
    backgroundColor: 'rgba(0, 0, 0, 0.3)',
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: borderRadius.xs,
  },
  deterrentRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  deterrentBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderRadius: borderRadius.md,
    borderWidth: 1.5,
  },
  deterrentBtnInactive: {
    backgroundColor: '#FFFFFF',
    borderColor: 'rgba(255, 255, 255, 0.3)',
  },
  deterrentBtnActive: {
    backgroundColor: '#FF1744',
    borderColor: '#FFFFFF',
  },
  deterrentBtnStrobeActive: {
    backgroundColor: '#FFD700',
    borderColor: '#FFFFFF',
  },
  deterrentText: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.deepMaroon,
  },
  deterrentTextActive: {
    color: '#FFFFFF',
  },
  deterrentTextStrobeActive: {
    color: '#1A1A1A',
  },
  securityBadgeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: 'rgba(0, 0, 0, 0.3)',
    paddingVertical: 6,
    paddingHorizontal: spacing.sm,
    borderRadius: borderRadius.sm,
    marginBottom: spacing.md,
  },
  securityBadgeText: {
    fontSize: 10,
    color: colors.goldLight,
    fontWeight: '600',
  },
  disarmBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: '#2E7D32',
    paddingVertical: 14,
    borderRadius: borderRadius.md,
    borderWidth: 1.5,
    borderColor: '#81C784',
  },
  disarmBtnText: {
    ...typography.bodyMedium,
    color: '#FFFFFF',
    fontWeight: '800',
    letterSpacing: 0.5,
  },
});
