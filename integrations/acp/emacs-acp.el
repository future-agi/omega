;;; omega-acp.el --- Emacs ACP configuration for Omega -*- lexical-binding: t; -*-

(defgroup omega-acp nil
  "Omega Agent Client Protocol (ACP) integration."
  :group 'tools)

(defcustom omega-acp-command '("node" "integrations/acp/omega-acp.mjs")
  "Command list used to launch the Omega ACP stdio server."
  :type '(repeat string)
  :group 'omega-acp)

(provide 'omega-acp)
;;; omega-acp.el ends here
