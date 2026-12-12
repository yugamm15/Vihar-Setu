import React, { useEffect } from 'react';
import { Linking } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { useAuthStore } from '../features/auth/hooks/useAuthStore';
import { realtimeBroadcastService } from '../core/services/realtimeBroadcastService';
import { pushService } from '../features/notifications/services/pushService';
import { AuthNavigator } from './AuthNavigator';
import { SevakNavigator } from './SevakNavigator';
import { ProfileSetupScreen } from '../features/auth/screens/ProfileSetupScreen';
import { SevakPendingApprovalScreen } from '../features/sevak/screens/SevakPendingApprovalScreen';
import { AccountDisabledScreen } from '../features/auth/screens/AccountDisabledScreen';
import { AdminNavigator } from './AdminNavigator';
import { SuperAdminNavigator } from './SuperAdminNavigator';
import { ROLES } from '../core/constants/roles';
import { JoinViharModal } from '../features/vihar/components/JoinViharModal';
import { useJoinViharStore } from '../features/vihar/hooks/useJoinViharStore';
import { parseInviteCodeFromUrl } from '../features/vihar/services/inviteLink';

export const AppNavigator = () => {
  const { isAuthenticated, role, status, profile, user } = useAuthStore();

  useEffect(() => {
    if (isAuthenticated && user?.id) {
      realtimeBroadcastService.init(user.id);
      // Push alerts for when the app is closed (no-op until Firebase is configured).
      pushService.register(user.id);
    } else {
      realtimeBroadcastService.cleanup();
    }
    return () => {
      realtimeBroadcastService.cleanup();
    };
  }, [isAuthenticated, user?.id]);

  // Vihar invite links (viharsetu://join/CODE or the https join link). The code is kept
  // until the sevika is logged in and approved; then the Join dialog opens with it.
  const [pendingInviteCode, setPendingInviteCode] = React.useState(null);
  useEffect(() => {
    const handle = (url) => {
      const code = parseInviteCodeFromUrl(url);
      if (code) setPendingInviteCode(code);
    };
    Linking.getInitialURL().then(handle).catch(() => {});
    const sub = Linking.addEventListener('url', ({ url }) => handle(url));
    return () => sub.remove();
  }, []);

  const userStatus = status || profile?.status || 'PENDING';

  // Check if profile information (Name, Phone, Area, City) has been captured
  const isProfileComplete = Boolean(
    profile?.full_name &&
      profile.full_name.trim().length > 0 &&
      profile?.phone &&
      profile.phone.trim().length > 0 &&
      profile?.area &&
      profile.area.trim().length > 0
  );

  const renderRoleNavigator = () => {
    if (!isAuthenticated) {
      return <AuthNavigator />;
    }

    // Security Gate: Suspended or rejected accounts cannot access operational modules
    if (userStatus === 'DISABLED' || userStatus === 'REJECTED') {
      return <AccountDisabledScreen status={userStatus} />;
    }

    switch (role) {
      case ROLES.SUPER_ADMIN:
        return <SuperAdminNavigator />;
      case ROLES.ADMIN:
        return <AdminNavigator />;
      case ROLES.SEVAK:
      default:
        // Step 1: If profile is not complete, show Profile Setup form first
        if (!isProfileComplete) {
          return <ProfileSetupScreen />;
        }

        // Step 2: Once details are saved to Supabase, show Restricted Pending Screen
        if (userStatus === 'PENDING') {
          return <SevakPendingApprovalScreen />;
        }

        // Step 3: Once approved by Admin, unlock full 5-tab Sevak app
        return <SevakNavigator />;
    }
  };

  const canJoinVihars =
    isAuthenticated &&
    (role === ROLES.SEVAK || !role) &&
    isProfileComplete &&
    userStatus === 'ACTIVE';

  useEffect(() => {
    if (canJoinVihars && pendingInviteCode) {
      useJoinViharStore.getState().open(pendingInviteCode, true);
      setPendingInviteCode(null);
    }
  }, [canJoinVihars, pendingInviteCode]);

  return (
    <NavigationContainer>
      {renderRoleNavigator()}
      {canJoinVihars ? <JoinViharModal /> : null}
    </NavigationContainer>
  );
};
