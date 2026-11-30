import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import './ConfirmDialog.css';

// "Are you sure?" in the site's own style, instead of the browser's plain pop-up.
//   const confirm = useConfirm();
//   if (!(await confirm({ title: 'Delete "Coffee Table"?', body: "This can't be undone.", confirmLabel: 'Delete', tone: 'danger' }))) return;
// The dialog names the action and the thing it acts on; destructive actions get a red button
// and the safe choice ("Keep it") has focus first, so Enter never deletes by accident.
const ConfirmContext = createContext(null);

export const ConfirmProvider = ({ children }) => {
  const [request, setRequest] = useState(null); // { title, body, confirmLabel, cancelLabel, tone, resolve }
  const confirm = useCallback((options) => new Promise((resolve) => {
    setRequest({ cancelLabel: 'Cancel', confirmLabel: 'Confirm', tone: 'default', ...options, resolve });
  }), []);
  const answer = (value) => {
    request?.resolve(value);
    setRequest(null);
  };
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {request && <ConfirmDialog {...request} onAnswer={answer} />}
    </ConfirmContext.Provider>
  );
};

// Falls back to the browser's pop-up if a component is ever used outside the provider.
export const useConfirm = () => useContext(ConfirmContext)
  || (async ({ title, body }) => window.confirm([title, body].filter(Boolean).join('\n\n')));

const ConfirmDialog = ({ title, body, confirmLabel, cancelLabel, tone, onAnswer }) => {
  const boxRef = useRef(null);
  const cancelRef = useRef(null);
  const confirmRef = useRef(null);
  const danger = tone === 'danger';
  const answerRef = useRef(onAnswer);
  answerRef.current = onAnswer;

  useEffect(() => {
    const before = document.activeElement;
    (danger ? cancelRef : confirmRef).current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); answerRef.current(false); return; }
      if (e.key !== 'Tab') return;
      // Keep focus inside the dialog.
      const items = [cancelRef.current, confirmRef.current].filter(Boolean);
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (before && typeof before.focus === 'function') before.focus();
    };
  }, [danger]);

  return (
    <div className="cf-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onAnswer(false); }}>
      <div ref={boxRef} className={`cf-box ${danger ? 'is-danger' : ''}`} role="alertdialog" aria-modal="true" aria-labelledby="cf-title" aria-describedby={body ? 'cf-body' : undefined}>
        <span className="cf-icon" aria-hidden="true">{danger ? <AlertTriangle size={20} /> : <HelpCircle size={20} />}</span>
        <h2 id="cf-title">{title}</h2>
        {body && <p id="cf-body">{body}</p>}
        <div className="cf-actions">
          <button ref={cancelRef} type="button" className="cf-btn cf-cancel" onClick={() => onAnswer(false)}>{cancelLabel}</button>
          <button ref={confirmRef} type="button" className={`cf-btn ${danger ? 'cf-danger' : 'cf-primary'}`} onClick={() => onAnswer(true)}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
};
