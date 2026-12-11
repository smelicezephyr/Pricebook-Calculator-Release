import { Link } from "wouter";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AlertCircle, ShieldAlert, ArrowLeft } from "lucide-react";

export function AccessDenied({
  title = "Access Denied",
  message = "Your account does not have permission to view this page. Contact your workspace administrator if you need access.",
}: {
  title?: string;
  message?: string;
}) {
  return (
    <div className="min-h-[60vh] w-full flex items-center justify-center p-4" data-testid="page-access-denied">
      <Card className="w-full max-w-md border-border shadow-sm">
        <CardContent className="pt-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <ShieldAlert className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-foreground">{title}</h1>
              <p className="text-xs text-muted-foreground">Restricted area</p>
            </div>
          </div>

          <p className="text-sm text-muted-foreground leading-relaxed">{message}</p>

          <div className="pt-2">
            <Link href="/">
              <Button className="gap-2" data-testid="button-return-calculator">
                <ArrowLeft className="h-4 w-4" />
                Return to Calculator
              </Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export default function NotFound() {
  return (
    <div className="min-h-[60vh] w-full flex items-center justify-center p-4" data-testid="page-not-found">
      <Card className="w-full max-w-md border-border shadow-sm">
        <CardContent className="pt-6 space-y-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-full bg-muted text-muted-foreground">
              <AlertCircle className="h-6 w-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-foreground">Page Not Found</h1>
              <p className="text-xs text-muted-foreground">Error 404</p>
            </div>
          </div>

          <p className="text-sm text-muted-foreground leading-relaxed">
            The page you requested could not be found or may have moved.
          </p>

          <div className="pt-2">
            <Link href="/">
              <Button className="gap-2" data-testid="button-return-calculator">
                <ArrowLeft className="h-4 w-4" />
                Return to Calculator
              </Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
