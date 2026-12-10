import { Slot } from "@radix-ui/react-slot";
import { cva } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

// Locally owned shadcn-style components. Native controls deliberately keep
// their ids, values, events and element types for the mission engine.
export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        outline: "border border-border bg-background hover:bg-accent hover:text-accent-foreground",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        destructive: "bg-destructive text-white hover:bg-destructive/90",
        legacy: "",
      },
      size: { default: "h-9 px-4 py-2", sm: "h-8 px-3", icon: "size-9", legacy: "" },
    },
    defaultVariants: { variant: "legacy", size: "legacy" },
  },
);
export function Button({ className, variant, size, asChild = false, type = "button", ...props }) {
  const Comp = asChild ? Slot : "button";
  return <Comp data-slot="button" className={cn(buttonVariants({ variant, size }), className)} {...(!asChild && {type})} {...props} />;
}
export function Card({ className, as: Comp = "section", ...props }) {
  return <Comp data-slot="card" className={cn("rounded-xl border border-border bg-card text-card-foreground shadow-sm", className)} {...props} />;
}
export function MetricCard(props) { return <Card as="div" {...props} />; }
export function CardHeader({ className, ...props }) { return <div data-slot="card-header" className={cn("flex items-center justify-between gap-2", className)} {...props} />; }
export function Badge({ className, ...props }) { return <span data-slot="badge" className={cn("inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-xs font-medium", className)} {...props} />; }
export function ButtonGroup({ className, ...props }) { return <div data-slot="button-group" className={cn("flex items-center", className)} {...props} />; }
export function TabsList({ className, ...props }) { return <nav data-slot="tabs-list" className={cn("inline-flex items-center rounded-lg bg-muted p-1", className)} {...props} />; }
export function TabsTrigger(props) { return <Button data-slot="tabs-trigger" {...props} />; }
export function Input({ className, ...props }) { return <input data-slot="input" className={cn("rounded-md border border-input bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring", className)} {...props} />; }
export function Label({ className, ...props }) { return <label data-slot="label" className={className} {...props} />; }
export function NativeSelect({ className, ...props }) { return <select data-slot="native-select" className={cn("rounded-md border border-input bg-background", className)} {...props} />; }
export function Slider(props) { return <input data-slot="slider" {...props} type="range" />; }
export function Switch(props) { return <input data-slot="switch" {...props} type="checkbox" />; }
// Modal state is managed by the core until the command layer is decoupled.
export function Dialog({ className, ...props }) { return <div data-slot="dialog" className={className} {...props} />; }
export function DialogContent({ className, ...props }) { return <div data-slot="dialog-content" className={cn("rounded-xl border border-border bg-card shadow-lg", className)} {...props} />; }
export function DialogHeader(props) { return <div data-slot="dialog-header" {...props} />; }
export function DialogFooter(props) { return <div data-slot="dialog-footer" {...props} />; }
export function DialogDescription(props) { return <p data-slot="dialog-description" {...props} />; }
export function Table(props) { return <table data-slot="table" {...props} />; }
export function TableHeader(props) { return <thead data-slot="table-header" {...props} />; }
export function TableBody(props) { return <tbody data-slot="table-body" {...props} />; }
export function TableRow(props) { return <tr data-slot="table-row" {...props} />; }
export function TableHead(props) { return <th data-slot="table-head" {...props} />; }
export function TableCell(props) { return <td data-slot="table-cell" {...props} />; }
export function Toast(props) { return <div data-slot="toast" {...props} />; }
