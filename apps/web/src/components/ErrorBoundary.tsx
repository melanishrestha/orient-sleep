import { Component, type ReactNode } from 'react';
import '../styles/consumer.css';

/** Last resort when a page crashes: a plain card instead of a blank screen. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="os-page">
        <main className="os-container-brief">
          <div className="os-surface-card" role="alert">
            <h1 className="os-serif-md">Something went wrong.</h1>
            <button type="button" className="os-btn-primary" onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        </main>
      </div>
    );
  }
}
