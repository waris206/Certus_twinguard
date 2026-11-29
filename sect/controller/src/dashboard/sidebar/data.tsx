import React from 'react';
import {
  HomeIcon, NetworksIcon, ConnectorIcon, ResourcesIcon,
  UsersIcon, GroupsIcon, PolicyIcon, DevicesIcon,
} from '@/components/icons/Icons';

export type SidebarPage = {
  title: string;
  icon: React.ReactNode;
  link: string;
};

// Home sits above the groups; the rest are shown under a group label.
export const home: SidebarPage = { title: 'Home', icon: <HomeIcon />, link: '/' };

export const groups: { label: string; pages: SidebarPage[] }[] = [
  {
    label: 'Network',
    pages: [
      { title: 'Networks', icon: <NetworksIcon />, link: '/networks' },
      { title: 'Connectors', icon: <ConnectorIcon />, link: '/connectors' },
      { title: 'Resources', icon: <ResourcesIcon />, link: '/resources' },
    ],
  },
  {
    label: 'Access',
    pages: [
      { title: 'Users', icon: <UsersIcon />, link: '/users' },
      { title: 'Groups', icon: <GroupsIcon />, link: '/groups' },
      { title: 'Policies', icon: <PolicyIcon />, link: '/policies' },
      { title: 'Devices', icon: <DevicesIcon />, link: '/devices' },
    ],
  },
];

// Flat list for the command palette.
export const data: SidebarPage[] = [home, ...groups.flatMap((g) => g.pages)];
