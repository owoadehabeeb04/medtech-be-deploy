import { Op } from "sequelize";
import { hashPassword } from "@medtech/utils";
import { ProductStatus } from "../../constants/enums";
import { ProductCategory } from "../categories/ProductCategory.model";
import { Merchant } from "../merchant/Merchant.model";
import { MerchantSettings } from "../merchant_settings/MerchantSettings.model";
import { PaymentDetails } from "../payment_details/PaymentDetails.model";
import { Product } from "../products/Product.model";
import { StoreDetails } from "../store_details/StoreDetails.model";

/**
 * Staging test data: pharmacies around Ikeja and Ikotun (Lagos), each with stock, so "pharmacies near me" has something to show.
 * Every seeded pharmacy signs in as seed.pharmacyN@yopmail.com, which is how remove() finds them again.
 */
const PASSWORD = "Seed#Pharmacy2026";
const EMAIL = (n: number) => `seed.pharmacy${n}@yopmail.com`;
const EMAIL_PATTERN = "seed.pharmacy%@yopmail.com";

type Spot = { name: string; address: string; city: string; landmark: string; lat: number; lng: number; radiusKm: number; fee: number };
const SPOTS: Spot[] = [
	{ name: "Allen Avenue Pharmacy", address: "12 Allen Avenue, Ikeja", city: "Ikeja", landmark: "Near Allen roundabout", lat: 6.6018, lng: 3.3515, radiusKm: 10, fee: 500 },
	{ name: "Ikeja City Health Pharmacy", address: "Obafemi Awolowo Way, Ikeja", city: "Ikeja", landmark: "Opposite Ikeja City Mall", lat: 6.6137, lng: 3.3555, radiusKm: 12, fee: 600 },
	{ name: "Alausa MedPlus Corner", address: "Secretariat Road, Alausa, Ikeja", city: "Ikeja", landmark: "Lagos State Secretariat", lat: 6.6142, lng: 3.3550, radiusKm: 8, fee: 500 },
	{ name: "Oregun Wellness Pharmacy", address: "Kudirat Abiola Way, Oregun", city: "Ikeja", landmark: "Near Oregun bus stop", lat: 6.6030, lng: 3.3680, radiusKm: 10, fee: 700 },
	{ name: "Maryland Care Pharmacy", address: "Ikorodu Road, Maryland", city: "Ikeja", landmark: "Maryland Mall", lat: 6.5667, lng: 3.3646, radiusKm: 10, fee: 800 },
	{ name: "Ojodu Berger Pharmacy", address: "Isheri Road, Ojodu Berger", city: "Ikeja", landmark: "Berger bus stop", lat: 6.6350, lng: 3.3570, radiusKm: 8, fee: 700 },
	{ name: "Ikotun Central Pharmacy", address: "Idimu Road, Ikotun", city: "Ikotun", landmark: "Ikotun roundabout", lat: 6.5500, lng: 3.2700, radiusKm: 10, fee: 500 },
	{ name: "Igando Family Pharmacy", address: "Igando Road, Igando", city: "Igando", landmark: "Near Igando market", lat: 6.5400, lng: 3.2400, radiusKm: 10, fee: 600 },
	{ name: "Egbeda Health Hub", address: "Egbeda-Idimu Road, Egbeda", city: "Egbeda", landmark: "Egbeda bus stop", lat: 6.5880, lng: 3.2970, radiusKm: 12, fee: 700 },
	{ name: "Ejigbo Prime Pharmacy", address: "Ejigbo Road, Ejigbo", city: "Ejigbo", landmark: "Ejigbo market", lat: 6.5530, lng: 3.3000, radiusKm: 6, fee: 800 },
];

// name, brand, base price (naira), needs a prescription
const CATALOGUE: Array<[string, string, number, boolean]> = [
	["Paracetamol 500mg (20 tablets)", "Emzor", 600, false],
	["Ibuprofen 400mg (10 tablets)", "Brufen", 900, false],
	["Amoxicillin 500mg (21 capsules)", "Amoxil", 2800, true],
	["Vitamin C 1000mg (30 tablets)", "Wellman", 3500, false],
	["Multivitamin Adult (30 tablets)", "Centrum", 8500, false],
	["Cetirizine 10mg (10 tablets)", "Zyrtec", 1200, false],
	["Oral Rehydration Salts (10 sachets)", "ORS", 1500, false],
	["Cough Syrup 100ml", "Benylin", 2200, false],
	["Artemether/Lumefantrine (6 tablets)", "Lonart", 2500, true],
	["Hand Sanitizer 250ml", "Dettol", 1800, false],
	["Blood Pressure Monitor", "Omron", 28000, false],
	["Digital Thermometer", "Beurer", 4500, false],
	["Metformin 500mg (30 tablets)", "Glucophage", 3200, true],
	["Zinc Sulphate 20mg (30 tablets)", "Zincovit", 1400, false],
];

export type SeedRun = {
	runId: string;
	state: "running" | "done" | "failed";
	startedAt: string;
	finishedAt?: string;
	pharmacies?: Array<{ id: string; name: string; email: string; city: string; products: number }>;
	error?: string;
};
let last: SeedRun | null = null;
export const getLastSeedRun = () => last;

const money = (value: number) => Math.round(value * 100) / 100;

async function seedOne(index: number, spot: Spot, categories: ProductCategory[], password: string) {
	const email = EMAIL(index + 1);
	let merchant = await Merchant.findOne({ where: { email } });
	if (!merchant) {
		merchant = await Merchant.create({
			email,
			firstName: spot.name.split(" ")[0],
			lastName: "Pharmacy",
			phoneNumber: `0803${String(1000000 + index * 7919).slice(0, 7)}`,
			phoneCountryCode: "+234",
			password,
			isVerified: true,
			isActive: true,
			onboardingCompleted: true,
			onboardingStep: 4,
			onboardingCompletedAt: new Date(),
		} as any);
	}
	if (!(await StoreDetails.findOne({ where: { merchantId: merchant.id } }))) {
		await StoreDetails.create({
			merchantId: merchant.id,
			businessName: spot.name,
			businessAddress: `${spot.address}, Lagos, Nigeria`,
			city: spot.city,
			state: "Lagos",
			landmark: spot.landmark,
			latitude: spot.lat,
			longitude: spot.lng,
			formattedAddress: `${spot.address}, Lagos, Nigeria`,
			storeDescription: `${spot.name}: genuine medicines, same-day delivery around ${spot.city}.`,
			openHour: "08:00",
			closeHour: "21:00",
			vacation: false,
		} as any);
	}
	if (!(await PaymentDetails.findOne({ where: { merchantId: merchant.id } }))) {
		await PaymentDetails.create({ merchantId: merchant.id, bankName: "Access Bank", bankCode: "044", bankAccountNumber: String(1000000000 + index), bankAccountName: spot.name, bankVerified: false } as any);
	}
	if (!(await MerchantSettings.findOne({ where: { merchantId: merchant.id } }))) {
		await MerchantSettings.create({
			merchantId: merchant.id,
			pushNotificationsEnabled: true,
			emailNotificationsEnabled: true,
			storePreferences: {
				acceptOrdersAutomatically: true,
				requireManualApprovalForPrescriptions: false,
				allowOutOfStockAlternatives: false,
				autoHideOutOfStock: false,
				enablePharmacyPickup: true,
				enableInHouseDelivery: true,
				deliveryRadius: spot.radiusKm,
				deliveryFeeType: "flat",
				deliveryFlatFee: spot.fee,
				deliveryPricePerKm: null,
				deliveryStartTime: "09:00",
				deliveryEndTime: "20:00",
				lowStockThreshold: 5,
				showLowStockLabel: true,
			},
		} as any);
	}

	// Each pharmacy stocks most of the catalogue, at slightly different prices, so comparing pharmacies is possible
	let products = 0;
	for (let i = 0; i < CATALOGUE.length; i += 1) {
		if ((i + index) % 7 === 6) continue; // leave a gap or two per pharmacy
		const [name, brand, base, rx] = CATALOGUE[i];
		if (await Product.findOne({ where: { merchantId: merchant.id, name } })) continue;
		const category = categories[i % categories.length];
		const price = money(base * (1 + ((index * 3 + i) % 7) / 50));
		const inventory = (index + i) % 9 === 0 ? 0 : 20 + ((index * 13 + i * 7) % 80);
		await Product.create({
			merchantId: merchant.id,
			name,
			description: `${name} by ${brand}. Test product for the staging app.`,
			category: category.name,
			categoryId: category.id,
			brand,
			sku: `SEED-${index + 1}-${i + 1}`,
			price,
			vat: money(price * 0.075),
			discountPercentage: i % 5 === 0 ? 10 : 0,
			minQuantity: 1,
			maxQuantity: 10,
			inventory,
			status: inventory === 0 ? ProductStatus.OUT_OF_STOCK : ProductStatus.IN_STOCK,
			images: [{ url: `https://via.placeholder.com/400x400?text=${encodeURIComponent(brand)}`, order: 1, isMain: true }],
			isActive: true,
			requiresPrescription: rx,
		} as any);
		products += 1;
	}
	return { id: merchant.id, name: spot.name, email, city: spot.city, products };
}

export function startSeed(count?: number): SeedRun {
	const run: SeedRun = { runId: Math.random().toString(16).slice(2, 10), state: "running", startedAt: new Date().toISOString() };
	last = run;
	void (async () => {
		try {
			const categories = await ProductCategory.findAll({ where: { isActive: true, isSelectable: true }, order: [["sortOrder", "ASC"]], limit: 8 });
			if (!categories.length) throw new Error("No product categories exist yet");
			const password = await hashPassword(PASSWORD);
			const spots = SPOTS.slice(0, Math.max(1, Math.min(SPOTS.length, Number(count) || SPOTS.length)));
			const out: NonNullable<SeedRun["pharmacies"]> = [];
			for (let i = 0; i < spots.length; i += 1) out.push(await seedOne(i, spots[i], categories, password));
			run.pharmacies = out;
			run.state = "done";
		} catch (error) {
			run.state = "failed";
			run.error = (error as Error).message;
		}
		run.finishedAt = new Date().toISOString();
	})();
	return run;
}

export async function removeSeed() {
	const merchants = await Merchant.findAll({ where: { email: { [Op.like]: EMAIL_PATTERN } }, attributes: ["id"], paranoid: false });
	const ids = merchants.map((merchant) => merchant.id);
	if (!ids.length) return { pharmacies: 0, products: 0 };
	const products = await Product.destroy({ where: { merchantId: ids }, force: true });
	await MerchantSettings.destroy({ where: { merchantId: ids }, force: true });
	await PaymentDetails.destroy({ where: { merchantId: ids }, force: true });
	await StoreDetails.destroy({ where: { merchantId: ids }, force: true });
	const removed = await Merchant.destroy({ where: { id: ids }, force: true });
	last = null;
	return { pharmacies: removed, products };
}
