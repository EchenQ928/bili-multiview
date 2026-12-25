import { useEffect, useRef, useState } from 'react';
import { useStable } from './useStable.js';

export function useControls({ players, select, resume, toggleSound, toggleChat }) {
  const root = useRef(null);
  const [visible, display] = useState(true);
  const [menu, open] = useState(null);
  const [full, setFull] = useState(false);
  const [notice, say] = useState('');
  const idle = useRef(null);
  const flash = useRef(null);
  const show = useStable(() => {
    display(true);
    clearTimeout(idle.current);
    idle.current = setTimeout(() => {
      if (!document.activeElement?.matches?.(':focus-visible')) display(false);
    }, 3300);
  });
  const toggleMenu = name => {
    open(menu === name ? null : name);
    show();
  };
  const fullscreen = useStable(async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await root.current.requestFullscreen();
    } catch {
      say('此浏览器暂不支持页面全屏');
      clearTimeout(flash.current);
      flash.current = setTimeout(() => say(''), 3000);
    }
  });
  const key = useStable(e => {
    if (e.defaultPrevented || e.repeat || e.altKey || e.metaKey || e.ctrlKey) return;
    show();
    if (e.key === 'Escape') {
      open(null);
      return;
    }
    if (e.target?.matches?.('input, select, textarea, [contenteditable]')) return;
    const k = e.key.toLowerCase();
    const room = players['1234567890'.indexOf(k)];
    if (room) select(room.roomId);
    else if (k === 'f') fullscreen();
    else if (k === 'a') resume();
    else if (k === 'm') toggleSound();
    else if (k === 'd') toggleChat();
    else return;
    e.preventDefault();
    open(null);
  });
  useEffect(() => {
    show();
    const sync = () => {
      setFull(!!document.fullscreenElement);
      show();
    };
    document.addEventListener('keydown', key);
    document.addEventListener('fullscreenchange', sync);
    return () => {
      clearTimeout(flash.current);
      clearTimeout(idle.current);
      document.removeEventListener('keydown', key);
      document.removeEventListener('fullscreenchange', sync);
    };
  }, [show, key]);
  return { root, visible: visible || !!menu, show, menu, open, toggleMenu, full, fullscreen, notice };
}
