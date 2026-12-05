import { AllowNull, Column, DataType, Default, Model, PrimaryKey, Table } from "sequelize-typescript";

export type ReconciliationFinding = {
	code: string;
	severity: "critical" | "warning";
	title: string;
	explain: string;
	count: number;
	// Up to 20 example rows, enough to find the problem; the full list comes from running the same query
	sample: Array<Record<string, unknown>>;
};

// One row per calendar day (Africa/Lagos). Running again the same day updates that day's row; reports are never deleted.
@Table({
	tableName: "drugstore_reconciliation_reports",
	timestamps: true,
})
export class ReconciliationReport extends Model<ReconciliationReport> {
	@PrimaryKey
	@Default(DataType.UUIDV4)
	@Column(DataType.UUID)
	declare id: string;

	@AllowNull(false)
	@Column(DataType.DATEONLY)
	declare runDate: string;

	// clean = no findings, issues = at least one finding
	@AllowNull(false)
	@Column(DataType.STRING(10))
	declare status: "clean" | "issues";

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare criticalCount: number;

	@AllowNull(false)
	@Default(0)
	@Column(DataType.INTEGER)
	declare warningCount: number;

	// Money and counts for the 24 hours before the run (kobo unless the name says otherwise)
	@AllowNull(false)
	@Column(DataType.JSONB)
	declare totals: Record<string, unknown>;

	@AllowNull(false)
	@Column(DataType.JSONB)
	declare findings: ReconciliationFinding[];

	@AllowNull(false)
	@Column(DataType.STRING(12))
	declare trigger: "schedule" | "manual";

	@AllowNull(false)
	@Column(DataType.DATE)
	declare startedAt: Date;

	@AllowNull(true)
	@Column(DataType.DATE)
	declare finishedAt: Date | null;
}
