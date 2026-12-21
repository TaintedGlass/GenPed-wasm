import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  /** Feedback for the copy button: the API can be absent or reject. */
  copy: 'idle' | 'copied' | 'failed';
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
  state: State = { error: null, copy: 'idle' };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error('GenPed render fault', error, info.componentStack);
  }

  /** Copy the stack, saying what happened: no API and a rejected write are
      both failures the user should see, not silent nothing. */
  copyDetails = (error: Error): void => {
    const text = String(error.stack ?? error.message);
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) {
      this.setState({ copy: 'failed' });
      return;
    }
    clipboard.writeText(text).then(
      () => this.setState({ copy: 'copied' }),
      () => this.setState({ copy: 'failed' }),
    );
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const copyLabel =
      this.state.copy === 'copied'
        ? 'Copied'
        : this.state.copy === 'failed'
          ? 'Could not copy'
          : 'Copy error details';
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
              onClick={() => this.copyDetails(error)}
            >
              {copyLabel}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
