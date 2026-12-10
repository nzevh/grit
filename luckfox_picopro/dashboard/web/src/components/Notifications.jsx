import { Toast } from "./ui/primitives.jsx";

export function Notifications() {
  return (
    <Toast className="toast" id="toast" role="status" aria-live="polite" />
  );
}
