import { Route, Routes } from 'react-router-dom';
import { CheckoutPage } from './pages/CheckoutPage';
import { LandingPage } from './pages/LandingPage';
import { OfferPage } from './pages/OfferPage';
import { QuizPage } from './pages/QuizPage';
import { ReceiptPage } from './pages/ReceiptPage';
import { ResultPage } from './pages/ResultPage';
import { TeamPage } from './pages/TeamPage';
import { UnsubscribePage } from './pages/UnsubscribePage';

export function App() {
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
