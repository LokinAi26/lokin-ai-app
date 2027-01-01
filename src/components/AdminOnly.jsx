import { useAuth } from "@/lib/AuthContext";
import ReleaseGate from "@/components/ReleaseGate";

export default function AdminOnly({ children }) {
  const { user } = useAuth();
  if (user?.role !== "admin") {
    return <ReleaseGate title="Admins only" body="This area is restricted to LOKIN administrators." />;
  }
  return children;
}