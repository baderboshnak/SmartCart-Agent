import type { Metadata } from 'next';
import { GroupToppings } from '@/components/group/group-toppings';

export const metadata: Metadata = {
  title: 'SmartCart · Group toppings',
  robots: { index: false, follow: false },
  referrer: 'no-referrer'
};

export default async function GroupPage({ params }: { params: Promise<{ token: string }> }) {
  return <GroupToppings token={(await params).token} />;
}
