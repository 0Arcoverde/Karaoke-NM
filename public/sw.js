// Service worker mínimo: só para mostrar notificações no celular
// (no Android, notificações de página precisam passar por um service worker).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: "window" }).then((abertas) => {
      const aba = abertas.find((c) => "focus" in c);
      return aba ? aba.focus() : self.clients.openWindow("/#fila");
    }),
  );
});
