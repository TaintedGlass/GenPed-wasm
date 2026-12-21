/** A toast: a confirmation that times out, or an error that waits to be dismissed. */
export interface Notice {
  text: string;
  kind: 'ok' | 'error';
}
