import { useEffect } from 'react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { CheckoutPage } from './pages/CheckoutPage';
import { LandingPage } from './pages/LandingPage';
import { OfferPage } from './pages/OfferPage';
import { QuizPage } from './pages/QuizPage';
import { ReceiptPage } from './pages/ReceiptPage';
import { ResultPage } from './pages/ResultPage';
import { TeamPage } from './pages/TeamPage';
import { UnsubscribePage } from './pages/UnsubscribePage';

/** Tab title by first path segment. Anything else is the landing page. */
const TITLES: Record<string, string> = {
  quiz: 'Sleep Quiz · Orient Sleep',
  result: 'Your Sleep Profile · Orient Sleep',
  offer: 'Your Code · Orient Sleep',
  checkout: 'Checkout · Orient Sleep',
  receipt: 'Receipt · Orient Sleep',
  unsubscribe: 'Unsubscribe · Orient Sleep',
  team: 'Team Dashboard · Orient Insights',
};

export function App() {
  const page = useLocation().pathname.split('/')[1] ?? '';
  useEffect(() => {
    document.title = TITLES[page] ?? 'Orient Sleep · $25 Overnight Sleep Test';
  }, [page]);

  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/quiz" element={<QuizPage />} />
      <Route path="/result" element={<ResultPage />} />
      <Route path="/offer" element={<OfferPage />} />
      <Route path="/checkout" element={<CheckoutPage />} />
      <Route path="/receipt" element={<ReceiptPage />} />
      <Route path="/unsubscribe/:token" element={<UnsubscribePage />} />
      <Route path="/team" element={<TeamPage />} />
      <Route path="/team/*" element={<TeamPage />} />
      <Route path="*" element={<LandingPage />} />
    </Routes>
  );
}
