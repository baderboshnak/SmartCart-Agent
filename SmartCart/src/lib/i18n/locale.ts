'use client';

import { createContext, useContext } from 'react';
import type { Language } from './language';
import { messages, type Messages } from './messages';

export const LocaleContext = createContext<Language>('en');

export function useMessages(): Messages {
  return messages[useContext(LocaleContext)];
}

export { localizedStore, localizedStoreNote, localizedQuantity, localizedError } from './display';
