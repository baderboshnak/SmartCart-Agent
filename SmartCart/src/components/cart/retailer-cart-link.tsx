'use client';

import type { ComponentProps, MouseEvent } from 'react';

function openRetailerWindow(event: MouseEvent<HTMLAnchorElement>) {
  const link = event.currentTarget;
  const modifiedClick = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  if (!link.hasAttribute('href') || event.button !== 0 || modifiedClick || !window.matchMedia('(pointer: fine)').matches) return;

  const retailerWindow = window.open('', '_blank', 'popup,width=1100,height=850');
  if (!retailerWindow) return;

  event.preventDefault();
  retailerWindow.opener = null;
  retailerWindow.location.replace(link.href);
}

export function RetailerCartLink(props: ComponentProps<'a'>) {
  return <a {...props} target="_blank" rel="noopener noreferrer" aria-description="Opens in a new window or tab" onClick={openRetailerWindow} />;
}
