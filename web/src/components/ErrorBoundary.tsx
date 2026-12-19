import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * A fault in the solver or the chart must not leave a blank page behind.
 *
 * The engine is pure and total, but a render fault — a chart node with no
 * position, a family store entry the browser refuses to parse — should still
 * show the user what happened and offer a way out, rather than a white
 * rectangle.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error('GenPed render fault', error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="fatal-error" role="alert">
        <div className="fatal-error-inner">
          <h1>Something went wrong in the workbench</h1>
          <p>
            This screen could not be drawn. Your saved families are still in this browser and
            were not touched.
          </p>
          <pre className="fatal-error-detail">{error.message}</pre>
          <div className="fatal-error-actions">
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                window.location.reload();
              }}
            >
              Reload the workbench
            </button>
            <button
              type="button"
              className="small-button"
              onClick={() => {
                void navigator.clipboard?.writeText(String(error.stack ?? error.message));
              }}
            >
              Copy error details
            </button>
          </div>
        </div>
      </div>
    );
  }
}
