"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import { useDatabase, useCollection, useMemoDatabase, updateDocumentNonBlocking, deleteDocumentNonBlocking, addDocumentNonBlocking } from "@/database";
import { collection, query, where, getDocs, orderBy, doc, updateDoc } from "@/database/mongo";
import { Input } from "@/components/ui/input";
import { SapDateInput } from "@/components/ui/sap-date-input";
import { toSAPDate, toIsoDate } from "@/lib/date-utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Search, Trash2, Loader2, Pencil, ArrowUpDown, ChevronUp, ChevronDown, X, Save, AlertCircle, FileText, Eye, Download, ExternalLink, Check } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogTrigger } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import PlantMultiSelect from "./PlantMultiSelect";
import { getCurrentUser, NO_MASTER_RECORDS_MESSAGE } from "@/lib/plant-master";
import { format } from 'date-fns';

type EditForm = {
  id: string;
  plantId: string;
  plantIds: string[];
  customerCode: string;
  customerName: string;
  inventoryType: string;
  documentType: string;
  documentCategory: string;
  materialCode: string;
  materialName: string;
  hsnSac: string;
  gstRate: string;
  price: string;
  validFrom: string;
  validTo: string;
  status: string;
  approvalFile: string;
  approvalFileName: string;
  createdBy: string;
  createdAt: string;
};

type CustomerUpdateResult = {
  customerCode: string;
  customerName: string;
  updatedRecords: number;
  failures: string[];
};

type CustomerUpdateSummary = {
  selectedCount: number;
  updatedCount: number;
  failedCount: number;
  customers: CustomerUpdateResult[];
};

const normalizeIdentityValue = (value: unknown) => String(value ?? "").trim().toUpperCase();
const normalizeIdentityDate = (value: unknown) => {
  const date = String(value ?? "").trim();
  return toIsoDate(date) || date.slice(0, 10);
};

const getCurrentUserInfo = () => {
  if (typeof window === "undefined") return { userId: "system", username: "SYSTEM" };
  try {
    const parsed = JSON.parse(localStorage.getItem("sikka_user") || "{}");
    return { userId: parsed.username || parsed.userId || "system", username: parsed.name || parsed.username || "SYSTEM" };
  } catch {
    return { userId: "system", username: "SYSTEM" };
  }
};

const postAuditLog = (payload: any) => {
  fetch('/api/audit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {});
};

// Helper to safely extract array of plant IDs from record
const getRecordPlants = (record: any): string[] => {
  if (Array.isArray(record.plantIds) && record.plantIds.length > 0) {
    return record.plantIds;
  }
  return record.plantId ? [record.plantId] : [];
};

export default function VK12() {
  const db = useDatabase();
  const [selectedPlants, setSelectedPlants] = useState<string[]>([]);
  const [authorizedPlantIds, setAuthorizedPlantIds] = useState<string[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [search, setSearch] = useState("");
  const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' } | null>(null);
  const [editing, setEditing] = useState<EditForm | null>(null);
  const [editingSourceRecord, setEditingSourceRecord] = useState<any>(null);
  const [pricingRecordOverrides, setPricingRecordOverrides] = useState<Record<string, any>>({});
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [multipleCustomerMode, setMultipleCustomerMode] = useState(false);
  const [selectedCustomerCodes, setSelectedCustomerCodes] = useState<string[]>([]);
  const [customerSearch, setCustomerSearch] = useState("");
  const [multiUpdateSummary, setMultiUpdateSummary] = useState<CustomerUpdateSummary | null>(null);
  const [confirmMultiUpdate, setConfirmMultiUpdate] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [deleting, setDeleting] = useState(false);

  const [extendValidityTarget, setExtendValidityTarget] = useState<any>(null);
  const [isExtending, setIsExtending] = useState(false);
  const [extendForm, setExtendForm] = useState({ newBasicRate: "", newValidFrom: "", newValidTo: "" });
  const [extendFormErrors, setExtendFormErrors] = useState<string[]>([]);

  useEffect(() => {
    const { assignedPlantIds, isAdmin } = getCurrentUser();
    setAuthorizedPlantIds(assignedPlantIds);
    setIsAdmin(isAdmin);
  }, []);

  const pricingQuery = useMemoDatabase(() => query(collection(db, "pricing"), orderBy("createdAt", "desc")), [db]);
  const { data: pricingRecords, isLoading: isPricingLoading } = useCollection(pricingQuery);

  const plantsQuery = useMemoDatabase(() => collection(db, "plants"), [db]);
  const { data: plants, isLoading: isPlantsLoading } = useCollection(plantsQuery);

  const customersQuery = useMemoDatabase(() => collection(db, "customers"), [db]);
  const { data: customers, isLoading: isCustomersLoading, error: customersError } = useCollection(customersQuery);

  const materialsQuery = useMemoDatabase(() => collection(db, "materials"), [db]);
  const { data: materials } = useCollection(materialsQuery);

  const allowedPlantIds = isAdmin ? undefined : (authorizedPlantIds.length ? authorizedPlantIds : undefined);

  const customerMap = useMemo(() => {
    const map: Record<string, any> = {};
    customers?.forEach(c => { map[c.customerId] = c; });
    return map;
  }, [customers]);

  const visibleCustomers = useMemo(() => {
    const searchTerm = customerSearch.trim().toLowerCase();
    const availableCustomers = customers ?? [];
    if (!searchTerm) return availableCustomers;
    return availableCustomers.filter(customer =>
      `${customer.customerId || ""} ${customer.name || ""}`.toLowerCase().includes(searchTerm)
    );
  }, [customers, customerSearch]);

  const selectedCustomers = useMemo(() => selectedCustomerCodes.map(customerCode => {
    const customer = (customers ?? []).find(c => normalizeIdentityValue(c.customerId) === normalizeIdentityValue(customerCode));
    return { customerCode, customerName: customer?.name || "Customer name unavailable" };
  }), [customers, selectedCustomerCodes]);

  const materialMap = useMemo(() => {
    const map: Record<string, any> = {};
    materials?.forEach(m => {
      if (m.materialCode) map[m.materialCode?.toUpperCase()] = m;
      if (m.productName) map[m.productName?.toUpperCase()] = m;
    });
    return map;
  }, [materials]);

  // Document Types & Charge Types sourced from MM03 saved records (materials)
  // filtered by selected Plant + Inventory Type
  const editingPlantIds = useMemo(() => {
    if (editing?.plantIds && editing.plantIds.length > 0) return editing.plantIds;
    if (editing?.plantId) return [editing.plantId];
    return [];
  }, [editing?.plantIds, editing?.plantId]);
  const editingInventoryType = editing?.inventoryType || "";

  const availableDocumentTypes = useMemo(() => {
    const types = new Set<string>();
    if (editing?.documentType) {
      types.add(editing.documentType);
    }
    if (materials) {
      materials.forEach(m => {
        const recPlants = getRecordPlants(m);
        const matchesPlant = editingPlantIds.length === 0 || editingPlantIds.some(pid => recPlants.includes(pid));
        const matchesInventory = !editingInventoryType || m.inventoryType === editingInventoryType;
        const isActive = !m.status || m.status === "Active";

        if (matchesPlant && matchesInventory && isActive && m.documentType) {
          types.add(m.documentType);
        }
      });
    }
    return Array.from(types);
  }, [materials, editingPlantIds, editingInventoryType, editing?.documentType]);

  const availableCategories = useMemo(() => {
    const categories = new Set<string>();
    if (editing?.documentCategory) {
      categories.add(editing.documentCategory);
    }
    if (materials) {
      materials.forEach(m => {
        const recPlants = getRecordPlants(m);
        const matchesPlant = editingPlantIds.length === 0 || editingPlantIds.some(pid => recPlants.includes(pid));
        const matchesInventory = !editingInventoryType || m.inventoryType === editingInventoryType;
        const matchesDocType = !editing?.documentType || m.documentType === editing.documentType;
        const isActive = !m.status || m.status === "Active";

        if (matchesPlant && matchesInventory && matchesDocType && isActive && m.documentCategory) {
          categories.add(m.documentCategory);
        }
      });
    }
    return Array.from(categories);
  }, [materials, editingPlantIds, editingInventoryType, editing?.documentType, editing?.documentCategory]);

  const handleSort = (key: string) => {
    let direction: 'asc' | 'desc' = 'asc';
    if (sortConfig && sortConfig.key === key && sortConfig.direction === 'asc') {
      direction = 'desc';
    }
    setSortConfig({ key, direction });
  };

  const sortedData = useMemo(() => {
    if (!pricingRecords) return [];

    let baseData = pricingRecords.map(record => ({ ...record, ...pricingRecordOverrides[record.id] }));
    // Plant authorization filter
    if (!isAdmin && authorizedPlantIds.length > 0) {
      baseData = baseData.filter(r => {
        const rPlants = getRecordPlants(r);
        return rPlants.some(p => authorizedPlantIds.includes(p));
      });
    }
    // Selected plant filter
    if (selectedPlants.length > 0) {
      baseData = baseData.filter(r => {
        const rPlants = getRecordPlants(r);
        return rPlants.some(p => selectedPlants.includes(p));
      });
    }

    const q = search.trim().toLowerCase();
    const filtered = baseData.filter(r => {
      const customerName = customerMap[r.customerCode]?.name || "";
      const materialName = r.materialName || materialMap[r.materialCode?.toUpperCase()]?.productName || "";
      const plantsText = getRecordPlants(r).join(" ");
      return [
        r.plantId, plantsText, r.inventoryType, r.documentType, r.documentCategory,
        r.customerCode, customerName, r.materialCode, materialName,
        r.hsnSac, r.gstRate, r.price, r.validFrom, r.validTo, r.status
      ].some(v => String(v ?? "").toLowerCase().includes(q));
    });

    if (!sortConfig) return filtered;
    return [...filtered].sort((a, b) => {
      const getVal = (r: any) => {
        if (sortConfig.key === 'customerName') return customerMap[r.customerCode]?.name || "";
        if (sortConfig.key === 'materialName') return r.materialName || materialMap[r.materialCode?.toUpperCase()]?.productName || "";
        if (sortConfig.key === 'plantId') return getRecordPlants(r).join(', ');
        return r[sortConfig.key];
      };
      const aVal = getVal(a);
      const bVal = getVal(b);
      if (aVal < bVal) return sortConfig.direction === 'asc' ? -1 : 1;
      if (aVal > bVal) return sortConfig.direction === 'asc' ? 1 : -1;
      return 0;
    });
  }, [pricingRecords, pricingRecordOverrides, isAdmin, authorizedPlantIds, selectedPlants, search, sortConfig, customerMap, materialMap]);

  const SortIcon = ({ column }: { column: string }) => {
    if (sortConfig?.key !== column) return <ArrowUpDown className="h-3 w-3 ml-1 opacity-30" />;
    return sortConfig.direction === 'asc' ? <ChevronUp className="h-3 w-3 ml-1 text-blue-600" /> : <ChevronDown className="h-3 w-3 ml-1 text-blue-600" />;
  };

  const openEdit = (record: any) => {
    const mat = materialMap[(record.materialCode || "").toUpperCase()];
    const recPlants = getRecordPlants(record);
    setEditingSourceRecord(record);
    setMultipleCustomerMode(false);
    setSelectedCustomerCodes([]);
    setCustomerSearch("");
    setMultiUpdateSummary(null);
    setConfirmMultiUpdate(false);
    setEditing({
      id: record.id,
      plantId: record.plantId || (recPlants[0] || ""),
      plantIds: recPlants.length > 0 ? recPlants : (record.plantId ? [record.plantId] : []),
      customerCode: record.customerCode || "",
      customerName: customerMap[record.customerCode]?.name || record.customerName || "",
      inventoryType: record.inventoryType || "",
      documentType: record.documentType || "",
      documentCategory: record.documentCategory || "",
      materialCode: record.materialCode || "",
      materialName: record.materialName || mat?.productName || "",
      hsnSac: record.hsnSac || mat?.hsnSac || "",
      gstRate: record.gstRate !== undefined ? String(record.gstRate) : (mat?.gstRate !== undefined ? String(mat.gstRate) : ""),
      price: record.price !== undefined ? String(record.price) : "",
      validFrom: toIsoDate(record.validFrom) || "",
      validTo: toIsoDate(record.validTo) || "9999-12-31",
      status: record.status || "Active",
      approvalFile: record.approvalFile || "",
      approvalFileName: record.approvalFileName || "",
      createdBy: record.createdBy || record.createdByName || "",
      createdAt: record.createdAt || "",
    });
    setFormErrors([]);
  };

  const updatePlantIds = (plantIds: string[]) => {
    setEditing(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        plantIds,
        plantId: plantIds[0] || "",
      };
    });
  };

  const updateField = (field: keyof EditForm, value: string) => {
    setEditing(prev => {
      if (!prev) return prev;
      return { ...prev, [field]: value };
    });
  };

  const handleMaterialChange = (code: string) => {
    if (!editing) return;
    const mat = materialMap[code?.toUpperCase()];
    setEditing({
      ...editing,
      materialCode: code,
      materialName: mat?.productName || "",
      hsnSac: mat?.hsnSac || "",
      gstRate: mat?.gstRate !== undefined ? String(mat.gstRate) : editing.gstRate,
    });
  };

  const validateForm = (): string[] => {
    if (!editing) return [];
    const errs: string[] = [];
    if (!editing.plantIds || editing.plantIds.length === 0) {
      errs.push("At least one Plant is mandatory");
    }
    if (!editing.customerCode) errs.push("Customer Code is mandatory");
    if (!editing.materialCode) errs.push("Material Code is mandatory");
    const price = editing.price.trim();
    if (price) {
      if (price.toUpperCase() !== "FIX" && (isNaN(Number(price)) || Number(price) <= 0)) {
        errs.push("Basic Rate must be a positive number or 'FIX'");
      }
    }
    if (!editing.validFrom) errs.push("Validity From is mandatory");
    return errs;
  };

  const handleSave = async () => {
    if (!editing) return;
    const errs = validateForm();
    if (multipleCustomerMode && selectedCustomerCodes.length === 0) {
      errs.push("Select at least one customer to update");
    }
    setFormErrors(errs);
    if (errs.length > 0) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: `Validation Error: ${errs.length} issue(s) in the edit form`, isError: true }
      }));
      return;
    }

    if (multipleCustomerMode && selectedCustomerCodes.length > 1) {
      setConfirmMultiUpdate(true);
      return;
    }

    if (multipleCustomerMode) {
      await applyMultiCustomerUpdate();
      return;
    }

    setSaving(true);
    try {
      const { id, createdBy, createdAt, ...dataToSave } = editing;
      const { userId, username } = getCurrentUserInfo();

      const approvalWorkflowEnabled = false;
      const targetStatus = approvalWorkflowEnabled ? "Pending Approval" : (editing.status || "Active");

      const selectedPlantIds = editing.plantIds && editing.plantIds.length > 0 ? editing.plantIds : (editing.plantId ? [editing.plantId] : []);
      const primaryPlant = selectedPlantIds[0] || "";

      const payload = {
        ...dataToSave,
        plantId: primaryPlant,
        plantIds: selectedPlantIds,
        customerCode: editing.customerCode,
        materialCode: editing.materialCode,
        materialName: editing.materialName,
        hsnSac: editing.hsnSac,
        gstRate: Number(editing.gstRate) || 0,
        price: editing.price.trim().toUpperCase() === 'FIX' || !editing.price.trim() ? 'FIX' : (parseFloat(editing.price) || 0),
        validFrom: editing.validFrom,
        validTo: editing.validTo || "9999-12-31",
        status: targetStatus,
        approvalFile: editing.approvalFile,
        approvalFileName: editing.approvalFileName,
        createdBy: editing.createdBy || username,
        createdAt: editing.createdAt || new Date().toISOString(),
        modifiedBy: username,
        modifiedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      updateDocumentNonBlocking(doc(db, "pricing", id), payload);

      // If multiple plants were selected, also ensure condition records exist for additional plants
      if (selectedPlantIds.length > 1) {
        for (let i = 1; i < selectedPlantIds.length; i++) {
          const addPlant = selectedPlantIds[i];
          const extraDoc = {
            ...payload,
            plantId: addPlant,
            plantIds: selectedPlantIds,
            createdAt: new Date().toISOString(),
            createdBy: username,
          };
          addDocumentNonBlocking(collection(db, "pricing"), extraDoc);
        }
      }

      postAuditLog({
        userId,
        username,
        action: 'UPDATE_PRICING_RECORD',
        settingName: `Pricing Rate ${editing.materialCode} for ${editing.customerCode} (${selectedPlantIds.join(', ')})`,
        previousValue: JSON.stringify({ price: editing.price, status: editing.status }),
        newValue: JSON.stringify({ price: payload.price, status: targetStatus, plantIds: selectedPlantIds }),
      });

      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: `Rate record ${editing.materialCode} updated successfully for ${selectedPlantIds.length} plant(s)`, isError: false }
      }));
      setEditing(null);
    } catch (error) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: "Update failed: Database synchronization error", isError: true }
      }));
    } finally {
      setSaving(false);
    }
  };

  const applyMultiCustomerUpdate = async () => {
    if (!editing || !editingSourceRecord) return;
    setSaving(true);
    setConfirmMultiUpdate(false);
    setFormErrors([]);
    const { userId, username } = getCurrentUserInfo();
    const selectedPlantIds = editing.plantIds.length > 0 ? editing.plantIds : [editing.plantId].filter(Boolean);
    const targetStatus = editing.status || "Active";
    const payload = {
      price: editing.price.trim().toUpperCase() === 'FIX' || !editing.price.trim() ? 'FIX' : (parseFloat(editing.price) || 0),
      gstRate: Number(editing.gstRate) || 0,
      status: targetStatus,
      modifiedBy: username,
      modifiedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const summary: CustomerUpdateSummary = {
      selectedCount: selectedCustomerCodes.length,
      updatedCount: 0,
      failedCount: 0,
      customers: selectedCustomerCodes.map(customerCode => {
        const customer = (customers ?? []).find(c => normalizeIdentityValue(c.customerId) === normalizeIdentityValue(customerCode));
        return { customerCode, customerName: customer?.name || "Customer name unavailable", updatedRecords: 0, failures: [] };
      }),
    };

    const source = editingSourceRecord;
    const matchesSourceCondition = (record: any, customerCode: string, plantId: string) => {
      const recordPlant = normalizeIdentityValue(record.plantId || getRecordPlants(record)[0] || "");
      return normalizeIdentityValue(record.customerCode) === normalizeIdentityValue(customerCode)
        && recordPlant === normalizeIdentityValue(plantId)
        && normalizeIdentityValue(record.conditionType) === normalizeIdentityValue(source.conditionType)
        && normalizeIdentityValue(record.keyCombination) === normalizeIdentityValue(source.keyCombination)
        && normalizeIdentityValue(record.inventoryType) === normalizeIdentityValue(source.inventoryType)
        && normalizeIdentityValue(record.documentType) === normalizeIdentityValue(source.documentType)
        && normalizeIdentityValue(record.documentCategory) === normalizeIdentityValue(source.documentCategory)
        && normalizeIdentityValue(record.materialCode) === normalizeIdentityValue(source.materialCode)
        && normalizeIdentityDate(record.validFrom) === normalizeIdentityDate(source.validFrom)
        && normalizeIdentityDate(record.validTo) === normalizeIdentityDate(source.validTo);
    };

    try {
      const snapshot = await getDocs(collection(db, "pricing"));
      const records = snapshot.docs.map(record => ({ id: record.id, ...record.data() }));
      for (const result of summary.customers) {
        for (const plantId of selectedPlantIds) {
          const matches = records.filter(record => matchesSourceCondition(record, result.customerCode, plantId));
          if (matches.length === 0) {
            result.failures.push(`Plant ${plantId}: no matching existing rate master record; no record was created.`);
            summary.failedCount += 1;
            continue;
          }
          if (matches.length > 1) {
            result.failures.push(`Plant ${plantId}: ${matches.length} matching records found; update skipped to avoid changing the wrong record.`);
            summary.failedCount += 1;
            continue;
          }

          const match = matches[0];
          try {
            await updateDoc(doc(db, "pricing", match.id), payload);
            setPricingRecordOverrides(previous => ({
              ...previous,
              [match.id]: { ...previous[match.id], ...payload },
            }));
            result.updatedRecords += 1;
            summary.updatedCount += 1;
            postAuditLog({
              userId,
              username,
              action: 'UPDATE_PRICING_RECORD',
              settingName: `Pricing Rate ${editing.materialCode} for ${result.customerCode} (${plantId})`,
              previousValue: JSON.stringify({ price: match.price, gstRate: match.gstRate, status: match.status }),
              newValue: JSON.stringify({ ...payload, plantId }),
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : "Database update failed";
            result.failures.push(`Plant ${plantId}: ${message}`);
            summary.failedCount += 1;
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to load current rate master records";
      summary.customers.forEach(result => {
        selectedPlantIds.forEach(plantId => {
          result.failures.push(`Plant ${plantId}: update was not attempted because existing records could not be checked. ${message}`);
          summary.failedCount += 1;
        });
      });
    } finally {
      setMultiUpdateSummary(summary);
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: {
          text: `Multi-customer update complete: ${summary.selectedCount} customer(s) selected, ${summary.updatedCount} record(s) updated, ${summary.failedCount} update(s) failed.`,
          isError: summary.failedCount > 0,
        }
      }));
      setSaving(false);
    }
  };

  const handleExtendSave = async () => {
    if (!extendValidityTarget) return;

    const { plantId, customerCode, materialCode, documentCategory } = extendValidityTarget;
    const { newBasicRate, newValidFrom, newValidTo } = extendForm;

    // Validation
    const errors: string[] = [];
    const rate = newBasicRate.trim();
    if (rate.toUpperCase() !== "FIX" && (isNaN(Number(rate)) || Number(rate) <= 0)) {
        errors.push("New Basic Rate must be a positive number or 'FIX'");
    }
    if (!newValidFrom) {
        errors.push("Extend Validity From date is mandatory.");
    }
    if (newValidTo && newValidFrom > newValidTo) {
        errors.push("Extend Validity To date cannot be before From date.");
    }

    if (errors.length > 0) {
        setExtendFormErrors(errors);
        return;
    }
    setExtendFormErrors([]);
    setIsExtending(true);

    try {
        // Check for overlapping periods
        const q = query(
            collection(db, "pricing"),
            where("plantId", "==", plantId),
            where("customerCode", "==", customerCode),
            where("materialCode", "==", materialCode),
            where("documentCategory", "==", documentCategory)
        );
        const snap = await getDocs(q);
        const existingPeriods = snap.docs.map(d => d.data());

        const newFrom = new Date(newValidFrom).getTime();
        const newTo = newValidTo ? new Date(newValidTo).getTime() : new Date("9999-12-31").getTime();

        const overlaps = existingPeriods.some(p => {
            const pFrom = new Date(p.validFrom).getTime();
            const pTo = p.validTo ? new Date(p.validTo).getTime() : new Date("9999-12-31").getTime();
            if (newFrom >= pFrom && newFrom <= pTo) return true;
            if (newTo >= pFrom && newTo <= pTo) return true;
            if (newFrom <= pFrom && newTo >= pTo) return true;
            return false;
        });

        if (overlaps) {
            setExtendFormErrors(["The new validity period overlaps with an existing period for this material."]);
            setIsExtending(false);
            return;
        }

        const { userId, username } = getCurrentUserInfo();
        
        const { id, ...restOfTarget } = extendValidityTarget;

        const newRecord = {
            ...restOfTarget,
            price: rate.toUpperCase() === 'FIX' ? 'FIX' : parseFloat(rate),
            validFrom: newValidFrom,
            validTo: newValidTo || "9999-12-31",
            createdAt: new Date().toISOString(),
            createdBy: username,
            modifiedAt: null,
            modifiedBy: null,
            status: 'Active',
        };

        await addDocumentNonBlocking(collection(db, "pricing"), newRecord);

        postAuditLog({
            userId,
            username,
            action: 'EXTEND_PRICING_VALIDITY',
            settingName: `Pricing Rate ${materialCode} for ${customerCode}`,
            previousValue: `Rate: ${extendValidityTarget.price}, Valid: ${extendValidityTarget.validFrom} to ${extendValidityTarget.validTo}`,
            newValue: `Rate: ${newBasicRate}, Valid: ${newValidFrom} to ${newValidTo}`,
        });

        window.dispatchEvent(new CustomEvent('sap-status', {
            detail: { text: `Validity extended for ${materialCode}. New record created.`, isError: false }
        }));

        setExtendValidityTarget(null);
        setExtendForm({ newBasicRate: "", newValidFrom: "", newValidTo: "" });

    } catch (e) {
        console.error("Failed to extend validity", e);
        window.dispatchEvent(new CustomEvent('sap-status', {
            detail: { text: "Failed to extend validity.", isError: true }
        }));
    } finally {
        setIsExtending(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { userId, username } = getCurrentUserInfo();
      deleteDocumentNonBlocking(doc(db, "pricing", deleteTarget.id));

      postAuditLog({
        userId,
        username,
        action: 'DELETE_PRICING_RECORD',
        settingName: `Pricing Rate ${deleteTarget.materialCode || ''} for ${deleteTarget.customerCode || ''}`,
        previousValue: JSON.stringify({ id: deleteTarget.id, materialCode: deleteTarget.materialCode, customerCode: deleteTarget.customerCode }),
        newValue: null,
      });

      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: "Rate record deleted permanently", isError: false }
      }));
      setDeleteTarget(null);
    } catch (e) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: "Deletion failed", isError: true }
      }));
    } finally {
      setDeleting(false);
    }
  };

  const pdfBlobUrl = useMemo(() => {
    const file = editing?.approvalFile;
    if (file?.startsWith('data:application/pdf')) {
      try {
        const parts = file.split(',');
        const base64 = parts[1];
        const binary = atob(base64);
        const array = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) array[i] = binary.charCodeAt(i);
        const blob = new Blob([array], { type: 'application/pdf' });
        return URL.createObjectURL(blob);
      } catch (e) {
        console.error("PDF Blob generation failed", e);
        return null;
      }
    }
    return null;
  }, [editing?.approvalFile]);

  useEffect(() => {
    return () => {
      if (pdfBlobUrl) URL.revokeObjectURL(pdfBlobUrl);
    };
  }, [pdfBlobUrl]);

  const openPdfInNewTab = () => {
    if (pdfBlobUrl) window.open(pdfBlobUrl, '_blank');
  };

  return (
    <div className="w-full flex flex-col bg-white min-h-full">
      <div className="bg-[#dae8f5] px-4 py-1 border-b border-gray-300">
        <div className="flex justify-between items-center">
          <h2 className="text-[13px] font-bold text-gray-800 uppercase italic tracking-wider">
            Change Condition Record (VK12)
          </h2>
          <span className="text-[10px] font-black text-gray-500 uppercase tracking-tighter">Rate Master • {sortedData.length} Entry(s)</span>
        </div>
      </div>

      <div className="bg-[#e7ebf1] border-b border-[#b5c7de] px-4 py-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-4 flex-wrap">
          <div className="flex items-center gap-2">
            <label className="text-[11px] font-bold text-gray-600 whitespace-nowrap">Plants</label>
            <div className="w-[240px]">
              <PlantMultiSelect
                plants={plants}
                selected={selectedPlants}
                onChange={setSelectedPlants}
                isLoading={isPlantsLoading}
                allowedPlantIds={allowedPlantIds}
                placeholder="All Plants..."
              />
            </div>
          </div>
          <div className="relative flex items-center bg-white border border-gray-400 h-6 w-72 px-1 group focus-within:border-blue-500">
             <Search className="h-3.5 w-3.5 text-gray-400 mr-1" />
             <input value={search} onChange={(e) => setSearch(e.target.value)} className="w-full h-full text-xs outline-none" placeholder="Search rate records..." />
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-auto no-scrollbar">
        {isPricingLoading ? (
          <div className="text-center py-20 text-[11px] font-bold uppercase tracking-widest animate-pulse text-gray-400">Syncing System Repository...</div>
        ) : sortedData.length === 0 ? (
          <div className="text-center py-20 text-[11px] font-bold uppercase text-red-500">{selectedPlants.length > 0 ? NO_MASTER_RECORDS_MESSAGE : "No rate records found"}</div>
        ) : (
        <Table className="min-w-[2000px]">
          <TableHeader className="bg-[#e7ebf1] sticky top-0 z-10 shadow-sm">
            <TableRow className="h-8 border-b-[#b5c7de]">
              <TableHead className="text-[11px] font-bold border-r w-10 text-center">#</TableHead>
              <TableHead onClick={() => handleSort('plantId')} className="text-[11px] font-bold border-r w-20 cursor-pointer hover:bg-gray-200">Plant <SortIcon column="plantId" /></TableHead>
              <TableHead onClick={() => handleSort('inventoryType')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">Inv. Type <SortIcon column="inventoryType" /></TableHead>
              <TableHead onClick={() => handleSort('documentType')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">Doc. Type <SortIcon column="documentType" /></TableHead>
              <TableHead onClick={() => handleSort('documentCategory')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">Charge Type <SortIcon column="documentCategory" /></TableHead>
              <TableHead onClick={() => handleSort('customerCode')} className="text-[11px] font-bold border-r w-28 cursor-pointer hover:bg-gray-200">Customer Code <SortIcon column="customerCode" /></TableHead>
              <TableHead onClick={() => handleSort('customerName')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">Customer Name <SortIcon column="customerName" /></TableHead>
              <TableHead onClick={() => handleSort('materialCode')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">Material Code <SortIcon column="materialCode" /></TableHead>
              <TableHead onClick={() => handleSort('materialName')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">Material Name <SortIcon column="materialName" /></TableHead>
              <TableHead onClick={() => handleSort('hsnSac')} className="text-[11px] font-bold border-r w-24 cursor-pointer hover:bg-gray-200">HSN/SAC <SortIcon column="hsnSac" /></TableHead>
              <TableHead onClick={() => handleSort('gstRate')} className="text-[11px] font-bold border-r w-16 text-center cursor-pointer hover:bg-gray-200">GST % <SortIcon column="gstRate" /></TableHead>
              <TableHead onClick={() => handleSort('price')} className="text-[11px] font-bold border-r w-24 text-right cursor-pointer hover:bg-gray-200">Basic Rate <SortIcon column="price" /></TableHead>
              <TableHead onClick={() => handleSort('validFrom')} className="text-[11px] font-bold border-r w-24 cursor-pointer hover:bg-gray-200">Valid From <SortIcon column="validFrom" /></TableHead>
              <TableHead onClick={() => handleSort('validTo')} className="text-[11px] font-bold border-r w-24 cursor-pointer hover:bg-gray-200">Valid To <SortIcon column="validTo" /></TableHead>
              <TableHead onClick={() => handleSort('status')} className="text-[11px] font-bold border-r w-24 cursor-pointer hover:bg-gray-200">Status <SortIcon column="status" /></TableHead>
              <TableHead className="text-[11px] font-bold w-40 text-center">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedData.map((r, i) => {
              const customerName = customerMap[r.customerCode]?.name || r.customerName || "-";
              const materialName = r.materialName || materialMap[r.materialCode?.toUpperCase()]?.productName || "-";
              return (
              <TableRow key={r.id} className="h-8 hover:bg-blue-50/30 transition-colors border-b border-gray-100 group">
                <TableCell className="p-0 text-center text-[10px] border-r text-gray-400 group-hover:text-blue-600">{i + 1}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r font-mono font-bold text-gray-600 text-center">{getRecordPlants(r).join(', ') || r.plantId || "-"}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center uppercase">{r.inventoryType || "-"}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center uppercase">{r.documentType || "-"}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center uppercase">{r.documentCategory || "-"}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r font-mono text-center">{r.customerCode}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-gray-700 truncate max-w-[160px]">{customerName}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r font-mono font-black text-blue-900">{r.materialCode}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-gray-700 truncate max-w-[160px]">{materialName}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r font-mono text-center">{r.hsnSac || "-"}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center font-bold text-gray-500">{r.gstRate}%</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-right font-bold text-emerald-800">
                  {String(r.price).trim().toUpperCase() === 'FIX' ? <span className="text-amber-700">FIX</span> : `INR ${Number(r.price).toLocaleString()}`}
                </TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center font-mono text-gray-500">{toSAPDate(r.validFrom)}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center font-mono text-gray-500">{toSAPDate(r.validTo)}</TableCell>
                <TableCell className="p-0 px-2 text-[10px] border-r text-center">
                  <span className={`px-2 py-0.5 rounded-full font-bold uppercase text-[9px] border ${String(r.status).toLowerCase() === 'active' || String(r.status).toLowerCase() === 'approved' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-gray-100 text-gray-500 border-gray-200'}`}>{r.status || "Active"}</span>
                </TableCell>
                <TableCell className="p-0 px-1 text-center">
                  <div className="flex items-center justify-center gap-1">
                    <Button size="sm" onClick={() => openEdit(r)} className="h-6 rounded-none px-2 bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold gap-1">
                      <Pencil className="h-3 w-3" /> Edit
                    </Button>
                    <Button size="sm" onClick={() => setExtendValidityTarget(r)} className="h-6 rounded-none px-2 bg-green-600 hover:bg-green-700 text-white text-[10px] font-bold gap-1">
                      <ExternalLink className="h-3 w-3" /> Extend
                    </Button>
                    <Button size="sm" variant="destructive" onClick={() => setDeleteTarget(r)} className="h-6 rounded-none px-2 text-[10px] font-bold gap-1">
                      <Trash2 className="h-3 w-3" /> Delete
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
              );
            })}
          </TableBody>
        </Table>
        )}
      </div>

      {/* Edit Dialog */}
      <Dialog open={!!editing} onOpenChange={(open) => { if (!open) setEditing(null); }} modal={false}>
        <DialogContent 
          className="max-w-4xl w-[95vw] max-h-[90vh] overflow-y-auto rounded-none border-gray-400 p-0 shadow-2xl z-50"
          onInteractOutside={(e) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest("[data-plant-dropdown]")) {
              e.preventDefault();
            }
          }}
        >
          <DialogHeader className="bg-[#dae8f5] px-4 py-2 border-b border-[#b5c7de]">
            <DialogTitle className="text-[13px] font-bold text-gray-800 uppercase italic tracking-wider">
              Edit Rate Master
            </DialogTitle>
          </DialogHeader>

          <div className="p-4 space-y-4">
            {formErrors.length > 0 && (
              <div className="px-3 py-2 bg-red-50 border border-red-200 rounded-sm flex items-start gap-2">
                <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                <div className="text-[11px] font-bold text-red-700 space-y-0.5">
                  {formErrors.map((e, i) => <div key={i}>• {e}</div>)}
                </div>
              </div>
            )}

            {multiUpdateSummary && (
              <div className={`border px-3 py-2 text-[11px] ${multiUpdateSummary.failedCount ? "border-amber-300 bg-amber-50" : "border-emerald-300 bg-emerald-50"}`}>
                <div className="font-bold">
                  Total Customers Selected: {multiUpdateSummary.selectedCount} · Successfully Updated: {multiUpdateSummary.updatedCount} · Failed Updates: {multiUpdateSummary.failedCount}
                </div>
                <div className="mt-2 space-y-2">
                  {multiUpdateSummary.customers.map(result => (
                    <div key={result.customerCode} className="border-t border-gray-200 pt-1">
                      <div className="font-semibold">{result.customerName} ({result.customerCode}) — {result.updatedRecords} record(s) updated</div>
                      {result.failures.map((failure, index) => (
                        <div key={`${result.customerCode}-${index}`} className="text-red-700">{failure}</div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {editing && (
              <>
              <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f9f9f9]">
                <div className="bg-[#dae8f5] px-3 py-1 border-b border-[#b5c7de] text-[12px] font-semibold text-gray-700">Header Data</div>
                <div className="p-3 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-2.5">
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Plant(s) <span className="text-red-500">*</span></label>
                    <div className="flex-1 min-w-0">
                      <PlantMultiSelect
                        plants={plants}
                        selected={editing.plantIds || []}
                        onChange={updatePlantIds}
                        allowedPlantIds={allowedPlantIds}
                        isLoading={isPlantsLoading}
                        disabled={multipleCustomerMode}
                        placeholder="Select Plant(s)..."
                      />
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Inventory Type</label>
                    <div className="flex-1 min-w-0">
                      <Select value={editing.inventoryType} onValueChange={v => updateField("inventoryType", v)} disabled={multipleCustomerMode}>
                        <SelectTrigger className="h-7 rounded-none border-gray-400 bg-white text-xs w-full focus:bg-[#fff9c4]"><SelectValue placeholder="Select Inventory Type" /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="Service Invoice">Service Invoice</SelectItem>
                          <SelectItem value="Supply Invoice">Supply Invoice</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Document Type</label>
                    <div className="flex-1 min-w-0">
                      <Select value={editing.documentType} onValueChange={v => updateField("documentType", v)} disabled={multipleCustomerMode}>
                        <SelectTrigger className="h-7 rounded-none border-gray-400 bg-white text-xs w-full focus:bg-[#fff9c4]"><SelectValue placeholder="Select Document Type" /></SelectTrigger>
                        <SelectContent>
                          {availableDocumentTypes.map(type => <SelectItem key={type} value={type}>{type}</SelectItem>)}
                          {availableDocumentTypes.length === 0 && (
                            <div className="px-2 py-3 text-center text-[10px] font-bold text-red-500">No Document Type configured.</div>
                          )}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Charge Type</label>
                    <div className="flex-1 min-w-0">
                      <Select value={editing.documentCategory} onValueChange={v => updateField("documentCategory", v)} disabled={multipleCustomerMode}>
                        <SelectTrigger className="h-7 rounded-none border-gray-400 bg-white text-xs w-full focus:bg-[#fff9c4]"><SelectValue placeholder="Select Charge Type" /></SelectTrigger>
                        <SelectContent>
                          {availableCategories.map(cat => <SelectItem key={cat} value={cat}>{cat}</SelectItem>)}
                          {availableCategories.length === 0 && (
                            <div className="px-2 py-3 text-center text-[10px] font-bold text-red-500">No Charge Type configured.</div>
                          )}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className={`flex items-center ${multipleCustomerMode ? "md:col-span-2 items-start" : ""}`}>
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Customer Code <span className="text-red-500">*</span></label>
                    <div className="flex-1 min-w-0">
                      <div className="space-y-1">
                        <label className="flex items-center gap-1.5 text-[10px] text-gray-600">
                          <input
                            type="checkbox"
                            checked={multipleCustomerMode}
                            onChange={event => {
                              const enabled = event.target.checked;
                              setMultipleCustomerMode(enabled);
                              setCustomerSearch("");
                              setMultiUpdateSummary(null);
                              setSelectedCustomerCodes(enabled && editing.customerCode ? [editing.customerCode] : []);
                            }}
                          />
                          Apply updates to multiple customers
                        </label>
                        {!multipleCustomerMode ? (
                          <Select value={editing.customerCode} onValueChange={v => updateField("customerCode", v)}>
                            <SelectTrigger className="h-7 rounded-none border-gray-400 bg-white text-xs w-full focus:bg-[#fff9c4]"><SelectValue placeholder="Select Customer" /></SelectTrigger>
                            <SelectContent>{customers?.map(c => <SelectItem key={c.id} value={c.customerId}>{c.customerId} - {c.name}</SelectItem>)}</SelectContent>
                          </Select>
                        ) : (
                          <div className="border border-gray-300 bg-white">
                            <Input
                              value={customerSearch}
                              onChange={event => setCustomerSearch(event.target.value)}
                              placeholder="Search customer code or name"
                              className="h-7 rounded-none border-0 border-b border-gray-200 text-[11px]"
                            />
                            <div className="flex items-center justify-between border-b border-gray-200 px-2 py-1 text-[10px]">
                              <span className="font-bold text-gray-600">{selectedCustomerCodes.length} selected</span>
                              <div className="flex gap-2">
                                <button
                                  type="button"
                                  className="font-bold text-blue-700 disabled:text-gray-400"
                                  disabled={visibleCustomers.length === 0}
                                  onClick={() => setSelectedCustomerCodes(previous => {
                                    const selected = new Set(previous.map(normalizeIdentityValue));
                                    return [...previous, ...visibleCustomers
                                      .filter(customer => !selected.has(normalizeIdentityValue(customer.customerId)))
                                      .map(customer => customer.customerId)];
                                  })}
                                >
                                  Select All
                                </button>
                                <button
                                  type="button"
                                  className="font-bold text-red-600 disabled:text-gray-400"
                                  disabled={selectedCustomerCodes.length === 0}
                                  onClick={() => setSelectedCustomerCodes([])}
                                >
                                  Clear Selection
                                </button>
                              </div>
                            </div>
                            <div className="max-h-32 overflow-y-auto p-1">
                              {visibleCustomers.length === 0 ? (
                                <div className="px-2 py-2 text-center text-[10px] text-gray-500">
                                  {customersError
                                    ? `Unable to load customers: ${customersError.message}`
                                    : isCustomersLoading
                                      ? "Loading customers..."
                                      : customers?.length
                                        ? "No customers match your search."
                                        : NO_MASTER_RECORDS_MESSAGE}
                                </div>
                              ) : visibleCustomers.map(customer => {
                                const selected = selectedCustomerCodes.some(code => normalizeIdentityValue(code) === normalizeIdentityValue(customer.customerId));
                                const toggleCustomer = () => setSelectedCustomerCodes(previous =>
                                  selected
                                    ? previous.filter(code => normalizeIdentityValue(code) !== normalizeIdentityValue(customer.customerId))
                                    : [...previous, customer.customerId]
                                );
                                return (
                                  <div
                                    key={customer.id}
                                    role="checkbox"
                                    aria-checked={selected}
                                    tabIndex={0}
                                    className="flex cursor-pointer items-center gap-2 px-2 py-1 text-[10px] hover:bg-blue-50"
                                    onClick={event => {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      toggleCustomer();
                                    }}
                                    onKeyDown={event => {
                                      if (event.key === " " || event.key === "Enter") {
                                        event.preventDefault();
                                        toggleCustomer();
                                      }
                                    }}
                                  >
                                    <span aria-hidden="true" className={`flex h-3.5 w-3.5 items-center justify-center border ${selected ? "border-blue-600 bg-blue-600 text-white" : "border-gray-400 bg-white"}`}>
                                      {selected && <Check className="h-3 w-3" />}
                                    </span>
                                    <span className="font-bold text-gray-800">{customer.customerId}</span>
                                    <span className="truncate text-gray-600">{customer.name}</span>
                                  </div>
                                );
                              })}
                            </div>
                            {selectedCustomers.length > 0 && (
                              <div className="border-t border-gray-200 p-2">
                                <div className="mb-1 text-[10px] font-bold uppercase text-gray-600">Selected Customer Codes</div>
                                <div className="flex flex-wrap gap-1">
                                  {selectedCustomers.map(customer => (
                                    <span key={customer.customerCode} className="inline-flex items-center gap-1 rounded-sm border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px]">
                                      <span className="font-bold">{customer.customerCode}</span>
                                      <span className="text-gray-600">{customer.customerName}</span>
                                      <button
                                        type="button"
                                        aria-label={`Remove ${customer.customerCode}`}
                                        className="font-bold text-red-600"
                                        onClick={() => setSelectedCustomerCodes(previous =>
                                          previous.filter(code => normalizeIdentityValue(code) !== normalizeIdentityValue(customer.customerCode))
                                        )}
                                      >
                                        ×
                                      </button>
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                        {multipleCustomerMode && (
                          <div className="text-[10px] text-amber-700">
                            Only matching existing records are updated. Condition details and validity dates are preserved; customers without an exact match are reported as failed.
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Validity From/To <span className="text-red-500">*</span></label>
                    <div className="flex-1 min-w-0 flex items-center gap-2">
                      <SapDateInput value={editing.validFrom} onChange={v => updateField("validFrom", v)} disabled={multipleCustomerMode} className="h-7 border border-gray-400 rounded-none bg-white text-xs flex-1" placeholder="DD-MMM-YYYY" />
                      <span className="text-gray-500 text-xs font-bold shrink-0">to</span>
                      <SapDateInput value={editing.validTo} onChange={v => updateField("validTo", v)} disabled={multipleCustomerMode} className="h-7 border border-gray-400 rounded-none bg-white text-xs flex-1" placeholder="DD-MMM-YYYY" />
                    </div>
                  </div>
                </div>
              </div>

              <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f9f9f9]">
                <div className="bg-[#dae8f5] px-3 py-1 border-b border-[#b5c7de] text-[12px] font-semibold text-gray-700">Material & Rate</div>
                <div className="p-3 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-2.5">
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Material Code <span className="text-red-500">*</span></label>
                    <div className="flex-1 min-w-0">
                      <Select value={editing.materialCode} onValueChange={handleMaterialChange} disabled={multipleCustomerMode}>
                        <SelectTrigger className="h-7 rounded-none border-gray-400 bg-white text-xs w-full focus:bg-[#fff9c4]"><SelectValue placeholder="Select Material" /></SelectTrigger>
                        <SelectContent>{materials?.map(m => <SelectItem key={m.id} value={m.materialCode || m.productName}>{m.materialCode || m.productName}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Material Name</label>
                    <div className="flex-1 min-w-0">
                      <Input value={editing.materialName} readOnly className="h-7 text-xs rounded-none border-gray-400 bg-gray-100 w-full" />
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">HSN/SAC</label>
                    <div className="flex-1 min-w-0">
                      <Input value={editing.hsnSac} readOnly className="h-7 text-xs rounded-none border-gray-400 bg-gray-100 font-mono w-full" />
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">GST Rate (%)</label>
                    <div className="flex-1 min-w-0">
                      <Input type="number" value={editing.gstRate} onChange={e => updateField("gstRate", e.target.value)} className="h-7 text-xs rounded-none border-gray-400 text-center w-full font-mono" />
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Basic Rate <span className="text-red-500">*</span></label>
                    <div className="flex-1 min-w-0">
                      <Input type="text" value={editing.price} onChange={e => updateField("price", e.target.value.toUpperCase())} placeholder="0.00 or FIX" className="h-7 text-xs rounded-none border-gray-400 text-right font-bold text-emerald-700 w-full" />
                    </div>
                  </div>
                  <div className="flex items-center">
                    <label className="w-32 text-xs font-semibold text-gray-700 shrink-0">Status</label>
                    <div className="flex-1 min-w-0">
                      <Select value={editing.status} onValueChange={v => updateField("status", v)}>
                        <SelectTrigger className="h-7 rounded-none border-gray-400 bg-white text-xs w-full focus:bg-[#fff9c4]"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="Active">Active</SelectItem>
                          <SelectItem value="Inactive">Inactive</SelectItem>
                          <SelectItem value="Approved">Approved</SelectItem>
                          <SelectItem value="Pending Approval">Pending Approval</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                </div>
              </div>

              <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f9f9f9]">
                <div className="bg-[#dae8f5] px-3 py-0.5 border-b border-[#b5c7de] text-[12px] font-semibold text-gray-700">Approval Attachment</div>
                <div className="p-3">
                  {editing.approvalFile ? (
                    <div className="flex items-center gap-3">
                      <span className="text-[10px] font-bold text-emerald-700 uppercase bg-emerald-50 px-2 py-0.5 border border-emerald-100 rounded-sm">{editing.approvalFileName || "DOC"}</span>
                      <Dialog>
                        <DialogTrigger asChild><Button variant="ghost" size="sm" className="h-7 rounded-none text-blue-700 font-bold text-[10px] uppercase gap-1.5"><Eye className="h-3.5 w-3.5" /> View</Button></DialogTrigger>
                        <DialogContent className="max-w-4xl p-0 rounded-none border-gray-400 overflow-hidden shadow-2xl">
                          <div className="bg-[#333e4f] text-white p-2 flex justify-between items-center">
                            <DialogTitle className="text-[11px] font-black uppercase tracking-widest pl-2">Document Verification</DialogTitle>
                            <DialogTrigger asChild><button className="hover:bg-white/10 p-1"><X className="h-4 w-4" /></button></DialogTrigger>
                          </div>
                          <div className="p-10 bg-gray-100 flex items-center justify-center">
                            {pdfBlobUrl ? (
                              <div className="text-center space-y-4">
                                <FileText className="h-20 w-20 text-red-500 mx-auto opacity-30" />
                                <Button onClick={openPdfInNewTab} className="bg-blue-700 rounded-none h-10 px-8 uppercase font-bold text-[11px]">Open Secure PDF Viewer</Button>
                              </div>
                            ) : (
                              <img src={editing.approvalFile} alt="Approval" className="max-w-full max-h-[70vh] object-contain shadow-2xl border-4 border-white" />
                            )}
                          </div>
                        </DialogContent>
                      </Dialog>
                      <Button variant="ghost" size="icon" disabled={multipleCustomerMode} className="h-6 w-6 text-red-500" onClick={() => { updateField("approvalFile", ""); updateField("approvalFileName", ""); }}><X className="h-3 w-3" /></Button>
                    </div>
                  ) : (
                    <span className="text-[10px] font-bold text-gray-400 uppercase">No attachment available</span>
                  )}
                </div>
              </div>
              </>
            )}
          </div>

          <DialogFooter className="px-4 py-3 border-t border-[#b5c7de] bg-[#f4f6f9]">
            <Button variant="outline" onClick={() => setEditing(null)} className="h-7 rounded-none text-[11px] font-bold">Cancel</Button>
            <Button onClick={handleSave} disabled={saving} className="h-7 rounded-none text-[11px] font-bold gap-1.5">
              {saving && <Loader2 className="h-3 w-3 animate-spin" />}
              {saving ? "SAVING..." : multipleCustomerMode ? "Update Selected Customers" : "Save Changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmMultiUpdate} onOpenChange={setConfirmMultiUpdate}>
        <AlertDialogContent className="max-w-md rounded-sm">
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm Multi-Customer Rate Update</AlertDialogTitle>
            <AlertDialogDescription className="text-[12px] leading-relaxed">
              Apply the edited rate, tax rate, and status to matching existing records for {selectedCustomerCodes.length} selected customer(s)?
              Customers without one exact matching condition record will be reported as failed. No records will be created, and validity dates and condition details will remain unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving} className="h-8 rounded-none text-[11px] font-bold">Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={() => { void applyMultiCustomerUpdate(); }}
              className="h-8 rounded-none text-[11px] font-bold"
            >
              Apply Updates
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      
      {/* Extend Validity Dialog */}
      <Dialog open={!!extendValidityTarget} onOpenChange={(open) => { if (!open) setExtendValidityTarget(null); }}>
        <DialogContent 
          className="max-w-2xl rounded-none border-gray-400 p-0 overflow-hidden shadow-2xl"
          onPointerDownOutside={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.preventDefault()}
        >
          <DialogHeader className="bg-[#dae8f5] px-4 py-2 border-b border-[#b5c7de]">
            <DialogTitle className="text-[13px] font-bold text-gray-800 uppercase italic tracking-wider">
              Extend Validity
            </DialogTitle>
          </DialogHeader>

          <div className="p-4 space-y-4">
            {extendFormErrors.length > 0 && (
              <div className="px-3 py-2 bg-red-50 border border-red-200 rounded-sm flex items-start gap-2">
                <AlertCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                <div className="text-[11px] font-bold text-red-700 space-y-0.5">
                  {extendFormErrors.map((e, i) => <div key={i}>• {e}</div>)}
                </div>
              </div>
            )}

            {extendValidityTarget && (
              <>
                <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-gray-50">
                  <div className="bg-gray-200 px-3 py-0.5 border-b border-[#b5c7de] text-[12px] font-semibold text-gray-700">Fixed Header Information</div>
                  <div className="p-3 grid grid-cols-2 gap-x-8 gap-y-2 text-xs">
                    <div className="flex justify-between"><span className="text-gray-500">Plant:</span> <span className="font-bold">{extendValidityTarget.plantId}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Charge Type:</span> <span className="font-bold">{extendValidityTarget.documentCategory}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Material Code:</span> <span className="font-bold">{extendValidityTarget.materialCode}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Material Name:</span> <span className="font-bold">{materialMap[extendValidityTarget.materialCode?.toUpperCase()]?.productName}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">GST Rate:</span> <span className="font-bold">{extendValidityTarget.gstRate}%</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">HSN/SAC Code:</span> <span className="font-bold">{extendValidityTarget.hsnSac}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Current Basic Rate:</span> <span className="font-bold text-emerald-700">{extendValidityTarget.price}</span></div>
                    <div className="flex justify-between"><span className="text-gray-500">Previous Validity:</span> <span className="font-bold">{toSAPDate(extendValidityTarget.validFrom)} - {toSAPDate(extendValidityTarget.validTo)}</span></div>
                  </div>
                </div>

                <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f9f9f9]">
                  <div className="bg-[#dae8f5] px-3 py-0.5 border-b border-[#b5c7de] text-[12px] font-semibold text-gray-700">Manual Entry Fields</div>
                  <div className="p-3 grid grid-cols-1 gap-y-3">
                    <div className="sap-selection-row items-center"><label className="sap-label w-32">New Basic Rate <span className="text-red-500">*</span></label>
                      <div className="sap-input-wrapper max-w-[150px]">
                        <Input 
                          type="text" 
                          value={extendForm.newBasicRate}
                          onChange={e => setExtendForm({...extendForm, newBasicRate: e.target.value.toUpperCase()})}
                          placeholder="0.00 or FIX" 
                          className="h-6 text-xs rounded-none border-gray-400 text-right font-bold text-emerald-700"
                        />
                      </div>
                    </div>
                     <div className="sap-selection-row items-center"><label className="sap-label w-32">Extend Validity From <span className="text-red-500">*</span></label>
                      <div className="sap-input-wrapper max-w-[150px]">
                        <SapDateInput value={extendForm.newValidFrom} onChange={v => setExtendForm({...extendForm, newValidFrom: v})} className="h-6 border border-gray-400 rounded-none bg-white" placeholder="DD-MMM-YYYY" />
                      </div>
                    </div>
                     <div className="sap-selection-row items-center"><label className="sap-label w-32">Extend Validity To</label>
                      <div className="sap-input-wrapper max-w-[150px]">
                        <SapDateInput value={extendForm.newValidTo} onChange={v => setExtendForm({...extendForm, newValidTo: v})} className="h-6 border border-gray-400 rounded-none bg-white" placeholder="DD-MMM-YYYY" />
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>

          <DialogFooter className="px-4 py-3 border-t border-[#b5c7de] bg-[#f4f6f9]">
            <Button variant="outline" onClick={() => setExtendValidityTarget(null)} className="h-7 rounded-none text-[11px] font-bold">Cancel</Button>
            <Button onClick={handleExtendSave} disabled={isExtending} className="h-7 rounded-none text-[11px] font-bold gap-1.5 bg-green-700 hover:bg-green-800">
              {isExtending && <Loader2 className="h-3 w-3 animate-spin" />}
              {isExtending ? "SAVING..." : "Save New Record"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>


      {/* Delete Warning Confirmation Popup */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent className="max-w-md rounded-sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-red-600 flex items-center gap-2">
              <Trash2 className="h-5 w-5" /> Confirm Rate Master Deletion
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[12px] leading-relaxed">
              Are you sure you want to delete this record?
              <br />
              <br />
              <span className="text-gray-500">Material: <b>{deleteTarget?.materialCode || "-"}</b> | Customer: <b>{deleteTarget?.customerCode || "-"}</b> | Plant: <b>{deleteTarget?.plantId || "-"}</b></span>
              <br />
              <br />
              This operation will permanently delete the record from the database.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting} className="h-8 rounded-none text-[11px] font-bold">No</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} disabled={deleting} className="h-8 rounded-none text-[11px] font-bold bg-red-600 hover:bg-red-700">
              {deleting ? "Deleting..." : "Yes, Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {saving && <div className="fixed bottom-10 right-10 bg-[#333e4f] text-white px-4 py-2 text-xs border border-white/20 animate-pulse z-50 flex items-center gap-2 font-bold"><Save className="h-4 w-4" /> COMMITING CHANGES...</div>}
    </div>
  );
}