(() => {
  async function open(loadPreview) {
    // Open on the click so mobile browsers allow navigation after the request.
    const popup = window.open("", "_blank");
    if (!popup) throw new Error("Allow pop-ups to open the invoice PDF.");
    popup.opener = null;
    popup.document.title = "Invoice PDF";
    popup.document.body.textContent = "Preparing PDF…";

    try {
      const { attachment } = await loadPreview();
      if (popup.closed) return;
      const bytes = Uint8Array.from(atob(attachment.content), (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      popup.location.replace(url);
      popup.focus();
      const timer = window.setInterval(() => {
        if (popup.closed) {
          URL.revokeObjectURL(url);
          window.clearInterval(timer);
        }
      }, 1000);
    } catch (error) {
      if (!popup.closed) popup.close();
      throw error;
    }
  }

  window.GreenGrinInvoicePreview = { open };
})();
