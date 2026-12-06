import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ThemeManifest } from '@riosoma/tokens';
import { trustedDocument } from '../../security/trusted-types';
import specimenStyles from './theme-specimen.css?url';
import './theme-preview.css';

/** A picker may be previewing a different theme from the shell.  Use a separate document so
 * theme selectors, fallback tokens, and font-face definitions never leak between the two. */
export function ThemeSpecimen({
  manifest,
  scheme,
  mode,
  fit = false,
}: {
  manifest: ThemeManifest;
  scheme: string;
  mode?: string | undefined;
  /** Fill a frame whose height the page sets, instead of growing to the specimen's height. */
  fit?: boolean;
}) {
  const { t, i18n } = useLingui();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState<{ source: string; body: HTMLElement | null }>();
  const { id, css, name, skin } = manifest;
  const activeMode = mode && manifest.modes.includes(mode) ? mode : undefined;

  const source = useMemo(() => {
    const links = [specimenStyles, `/themes/${id}/${css}`].map((url) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = new URL(url, document.baseURI).href;
      return link.outerHTML;
    });
    return trustedDocument(`<!doctype html><html><head>${links.join('')}</head><body></body></html>`);
  }, [css, id]);
  const current = loaded?.source === source ? loaded : undefined;
  const body = current?.body;

  useLayoutEffect(() => {
    const root = body?.ownerDocument.documentElement;
    if (!root) return;
    root.setAttribute('lang', i18n.locale);
    root.setAttribute('dir', document.documentElement.dir);
    root.setAttribute('data-theme', id);
    root.setAttribute('data-scheme', scheme);
    if (activeMode) root.setAttribute('data-mode', activeMode);
    else root.removeAttribute('data-mode');
    if (skin) root.setAttribute('data-theme-skin', skin);
    else root.removeAttribute('data-theme-skin');
  }, [activeMode, body, i18n.locale, id, scheme, skin]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    // The frame's own document holds the specimen, so sizing it never changes React state.
    const specimen = body ? frame?.contentDocument?.body : undefined;
    if (!frame || !specimen) return;
    const updateHeight = () => {
      if (!fit) {
        frame.height = String(Math.ceil(specimen.getBoundingClientRect().height));
        return;
      }
      // A specimen taller than its fixed frame shrinks to fit rather than being cut off.
      const natural = specimen.offsetHeight;
      const room = frame.clientHeight;
      specimen.style.transformOrigin = 'top center';
      specimen.style.transform = natural > room && room > 0 ? `scale(${room / natural})` : '';
    };
    const observer = new ResizeObserver(updateHeight);
    frame.dataset.ready = '';
    updateHeight();
    observer.observe(specimen);
    if (fit) observer.observe(frame);
    return () => {
      observer.disconnect();
      delete frame.dataset.ready;
    };
  }, [body, fit]);

  return (
    <>
      <iframe
        key={id}
        ref={frameRef}
        className="rio-theme-preview"
        title={t({ id: 'themes.preview.title', message: 'Theme preview' })}
        sandbox="allow-same-origin"
        srcDoc={source}
        onLoad={({ currentTarget }) => {
          const doc = currentTarget.contentDocument;
          if (doc?.URL !== 'about:srcdoc') return;
          // WebKit blocks callbacks inside the sandbox, including stylesheet load handlers.
          const styles = [...doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
          setLoaded({ source, body: styles.length === 2 && styles.every((link) => link.sheet) ? doc.body : null });
        }}
        aria-hidden="true"
        inert
        tabIndex={-1}
      />
      {current && !body ? (
        <p className="rio-theme-picker__status" role="status">
          <Trans id="themes.preview.failed">Theme preview unavailable.</Trans>
        </p>
      ) : null}
      {body &&
        createPortal(
          <div className="rio-theme-specimen">
            <div className="rio-card">
              <h2 className="rio-heading">{name}</h2>
              <p>
                <Trans id="themes.preview.body">Design library</Trans>
              </p>
              <div className="rio-theme-specimen__controls">
                <div className="rio-field">
                  <span className="rio-field__label">
                    <Trans id="themes.preview.field">Collection</Trans>
                  </span>
                  <span className="rio-field__control">
                    <Trans id="themes.preview.value">Print and typography</Trans>
                  </span>
                </div>
                <span className="rio-button" data-variant="primary">
                  <span className="rio-button__content">
                    <Trans id="themes.preview.action">New record</Trans>
                  </span>
                </span>
              </div>
            </div>
          </div>,
          body,
        )}
    </>
  );
}
